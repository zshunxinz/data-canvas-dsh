/**
 * Single-recipe replay orchestration.
 *
 * - query recipes run in a worker through the existing DataStore query path;
 * - Agent recipes are delegated by sending the saved tool arguments back to
 *   the user's DSH session; the plugin never executes stored code itself.
 *   The existing tools/result observer matches the replay by session + tool +
 *   argument hash and compares the captured output fingerprint.
 *
 * Every run is a sidecar under recipe-replay-runs/<runId>.json. Old results,
 * cards, recipes and files are never modified.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { CanvasError } from './store.js'
import { RecipeStore } from './recipe-store.js'
import { AGENT_TOOL_NAMES, sha256, stableStringify } from './recipes.js'
import { recipeResultText } from './recipe-capture.js'

const RUN_ID = /^rpl_[a-f0-9]{32}$/
const DEFAULT_TTL_MS = 15 * 60 * 1000
const DEFAULT_WORKER_TIMEOUT_MS = 120 * 1000

function newRunId () {
  return `rpl_${randomUUID().replace(/-/g, '').slice(0, 32)}`
}

function expectedOutput (recipe) {
  if (recipe.executor.kind === 'plugin-query') {
    const output = (recipe.outputs ?? []).find(item => item.kind === 'result')
    return { kind: 'result', result_hash: output?.result_hash ?? null }
  }
  const output = (recipe.outputs ?? []).find(item => item.kind === 'stdout')
  return { kind: 'stdout', sha256: output?.sha256 ?? null }
}

export function replayPrompt (recipe, run) {
  const tool = recipe.executor.tool
  const args = JSON.stringify(recipe.executor.arguments ?? null, null, 2)
  return [
    'data-canvas-dsh 计算配方重放（用户在画布中显式触发）。',
    `run_id: ${run.id}`,
    `recipe_id: ${recipe.id}`,
    `工具: ${tool}`,
    '',
    '请只做下面一件事：用该工具原样执行已保存的参数。',
    '不要改写代码或命令，不要换工具，不要创建或修改画布卡片，不要继续分析。',
    '如果缺少输入/环境或工具不可用，请直接说明失败原因，不要自行猜测或补写。',
    '执行完成后无需调用额外工具；插件会从该工具的实际结果自动校验输出指纹。',
    '',
    '已保存的工具参数（JSON）：',
    '```json',
    args,
    '```',
  ].join('\n')
}

export class RecipeReplayService {
  constructor (root, {
    sessionController,
    clock = () => new Date(),
    workerFactory = (storageRoot, recipe) => new Worker(new URL('./recipe-replay-worker.js', import.meta.url), { workerData: { root: storageRoot, recipe } }),
    workerTimeoutMs = DEFAULT_WORKER_TIMEOUT_MS,
    ttlMs = DEFAULT_TTL_MS,
  } = {}) {
    this.root = root
    this.sessionController = sessionController
    this.clock = clock
    this.workerFactory = workerFactory
    this.workerTimeoutMs = workerTimeoutMs
    this.ttlMs = ttlMs
    this.store = new RecipeStore(root)
    this.dir = join(root, 'recipe-replay-runs')
  }

  runPath (id) {
    if (typeof id !== 'string' || !RUN_ID.test(id)) throw new CanvasError('REPLAY_NOT_FOUND', '重放记录不存在')
    return join(this.dir, `${id}.json`)
  }

  readRun (id) {
    const path = this.runPath(id)
    if (!existsSync(path)) throw new CanvasError('REPLAY_NOT_FOUND', `重放记录不存在：${id}`)
    let run
    try { run = JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
      throw new CanvasError('CORRUPT_REPLAY', `重放记录损坏：${error.message}`)
    }
    return this.expireRun(run)
  }

  writeRun (run) {
    mkdirSync(this.dir, { recursive: true })
    const path = this.runPath(run.id)
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(run, null, 2), { encoding: 'utf8', flag: 'wx' })
      renameSync(tmp, path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best effort */ }
      throw error
    }
    return run
  }

  expireRun (run) {
    if (run.status !== 'running' || !run.expires_at) return run
    const expires = Date.parse(run.expires_at)
    if (!Number.isFinite(expires) || this.clock().getTime() <= expires) return run
    run.status = 'failed'
    run.error = { code: 'REPLAY_TIMEOUT', message: '重放等待超时' }
    run.finished_at = new Date(this.clock()).toISOString()
    return this.writeRun(run)
  }

  listRuns (recipeId) {
    this.store.get(recipeId)
    let names
    try { names = readdirSync(this.dir) } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const runs = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (!RUN_ID.test(id)) continue
      let run
      try { run = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) } catch { continue }
      if (run.recipe_id !== recipeId) continue
      runs.push(this.expireRun(run))
    }
    return runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
  }

  getRun (id) {
    return this.readRun(id)
  }

  async start (recipeId, input = {}) {
    const recipe = this.store.get(recipeId)
    if (recipe.completeness !== 'complete') {
      throw new CanvasError('RECIPE_NOT_COMPLETE', '配方尚未补全输入与环境声明，暂不能重放')
    }
    const active = this.listRuns(recipeId).find(run => run.status === 'running')
    if (active) throw new CanvasError('REPLAY_CONFLICT', '该配方已有重放任务进行中')

    const isQuery = recipe.executor.kind === 'plugin-query'
    const sessionId = typeof input.session_id === 'string' && input.session_id
      ? input.session_id
      : recipe.origin?.session_id ?? null
    if (!isQuery) {
      if (!this.sessionController || typeof this.sessionController.prompt !== 'function') {
        throw new CanvasError('REPLAY_UNAVAILABLE', '当前 DSH 宿主没有可用的会话执行接口')
      }
      if (!sessionId) throw new CanvasError('REPLAY_SESSION_REQUIRED', 'Agent 配方重放需要会话 ID')
    }

    const started = new Date(this.clock())
    const run = {
      id: newRunId(),
      recipe_id: recipe.id,
      kind: 'reproduce',
      executor: isQuery ? 'query' : 'agent',
      status: 'running',
      session_id: isQuery ? null : sessionId,
      request_id: isQuery ? null : randomUUID(),
      executor_tool: recipe.executor.tool,
      executor_sha256: recipe.executor.sha256,
      expected: expectedOutput(recipe),
      observed: null,
      match: null,
      result_id: null,
      error: null,
      started_at: started.toISOString(),
      expires_at: new Date(started.getTime() + this.ttlMs).toISOString(),
      finished_at: null,
    }
    this.writeRun(run)

    if (isQuery) {
      void this.executeQuery(run, recipe)
      return run
    }

    try {
      const accepted = await this.sessionController.prompt({
        requestId: run.request_id,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: replayPrompt(recipe, run) }],
      }, new AbortController().signal)
      if (!accepted?.accepted) throw new Error('会话未接受重放请求')
      return run
    } catch (error) {
      run.status = 'failed'
      run.error = { code: error?.code || 'REPLAY_PROMPT_FAILED', message: error?.message || String(error) }
      run.finished_at = new Date(this.clock()).toISOString()
      this.writeRun(run)
      throw error
    }
  }

  async executeQuery (run, recipe) {
    let worker
    try {
      worker = this.workerFactory(this.root, recipe)
      const value = await new Promise((resolve, reject) => {
        let settled = false
        const finish = (error, result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try { void worker.terminate() } catch { /* best effort */ }
          if (error) reject(error)
          else resolve(result)
        }
        const timer = setTimeout(() => finish(Object.assign(new Error('查询配方重放超时'), { code: 'REPLAY_TIMEOUT' })), this.workerTimeoutMs)
        worker.once('message', message => {
          if (message?.ok) finish(null, message.value)
          else finish(Object.assign(new Error(message?.error?.message || '查询配方重放失败'), { code: message?.error?.code || 'REPLAY_FAILED' }))
        })
        worker.once('error', finish)
        worker.once('exit', code => { if (!settled) finish(Object.assign(new Error(`查询配方重放进程退出 (${code})`), { code: 'REPLAY_WORKER_EXIT' })) })
      })
      const expectedHash = run.expected?.result_hash ?? null
      run.observed = {
        result_id: value.result_id,
        result_hash: value.result_hash ?? null,
        source_hash: value.source_hash ?? null,
        row_count: value.row_count ?? null,
        coverage: value.coverage ?? null,
      }
      run.result_id = value.result_id ?? null
      run.match = expectedHash && run.observed.result_hash
        ? (expectedHash === run.observed.result_hash ? 'same' : 'different')
        : 'unavailable'
      run.status = 'succeeded'
      if (value.result_id) {
        try { this.store.linkResult(value.result_id, run.recipe_id) } catch { /* trace falls back to the run record */ }
      }
    } catch (error) {
      run.status = 'failed'
      run.error = { code: error?.code || 'REPLAY_FAILED', message: error?.message || String(error) }
    }
    run.finished_at = new Date(this.clock()).toISOString()
    try { this.writeRun(run) } catch { /* the route has already returned a run id; keep the original error */ }
  }

  /** Match a real tools/result event to the oldest matching active Agent replay. */
  observeToolResult (exec, result) {
    const sessionId = exec?.agent?.id == null ? '' : String(exec.agent.id)
    const tool = exec?.name == null ? '' : String(exec.name)
    if (!sessionId || !AGENT_TOOL_NAMES.includes(tool) || !existsSync(this.dir)) return null
    let names
    try { names = readdirSync(this.dir) } catch { return null }
    const argsSha = sha256(stableStringify(exec.arguments ?? null))
    const candidates = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      let run
      try { run = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) } catch { continue }
      if (run.status !== 'running' || run.executor !== 'agent') continue
      if (run.session_id !== sessionId || run.executor_tool !== tool || run.executor_sha256 !== argsSha) continue
      const checked = this.expireRun(run)
      if (checked.status === 'running') candidates.push(checked)
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)))
    const matched = candidates[0]
    if (result?.isError) {
      matched.status = 'failed'
      matched.error = { code: 'TOOL_FAILED', message: String(recipeResultText(result)).slice(0, 2000) || '重放工具调用失败' }
    } else {
      const text = recipeResultText(result)
      matched.observed = { tool, sha256: sha256(text), bytes: Buffer.byteLength(text) }
      const expectedHash = matched.expected?.sha256 ?? null
      matched.match = expectedHash && matched.observed.sha256
        ? (expectedHash === matched.observed.sha256 ? 'same' : 'different')
        : 'unavailable'
      matched.status = 'succeeded'
    }
    matched.finished_at = new Date(this.clock()).toISOString()
    return this.writeRun(matched)
  }
}

export function observeReplayToolResult (root, exec, result) {
  try {
    return new RecipeReplayService(root).observeToolResult(exec, result)
  } catch {
    return null
  }
}

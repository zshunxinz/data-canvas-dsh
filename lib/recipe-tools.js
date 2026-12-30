/**
 * Optional provenance enrichment for captured recipes.
 *
 * Agent code is the mainline. The plugin cannot infer every file or runtime
 * input from a tool call, so an Agent/user may attach an explicit manifest
 * (inputs + environment) without altering any result, card, or tool contract.
 * This tool never replays code and is never required for normal creation.
 */

import { RecipeStore } from './recipe-store.js'
import { DataStore } from './data-store.js'
import { recipeIdForRef, recipeSummary } from './recipes.js'

const str = description => ({ type: 'string', description })

function inputError (message) {
  const error = new Error(message)
  error.code = 'INVALID_RECIPE_INPUT'
  return error
}

function normalizeInput (root, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.kind !== 'string') {
    throw inputError('输入项必须是带 kind 的对象')
  }
  if (input.kind === 'result') {
    if (typeof input.result_id !== 'string' || !input.result_id) throw inputError('result 输入缺少 result_id')
    const result = new DataStore(root).result(input.result_id)
    return {
      kind: 'result',
      result_id: result.id,
      result_hash: result.result_hash ?? null,
      source_hash: result.source_hash ?? null,
      source_id: result.source_id ?? null,
    }
  }
  if (input.kind === 'datasource') {
    if (typeof input.datasource_id !== 'string' || !input.datasource_id) throw inputError('datasource 输入缺少 datasource_id')
    const source = new DataStore(root).get(input.datasource_id)
    return {
      kind: 'datasource',
      datasource_id: source.id,
      content_hash: source.content_hash ?? null,
      ...(source.name ? { name: source.name } : {}),
      ...(source.kind ? { source_kind: source.kind } : {}),
    }
  }
  if (input.kind === 'file') {
    if (typeof input.path !== 'string' || !input.path.trim()) throw inputError('file 输入缺少 path')
    if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(input.sha256)) {
      throw inputError('file 输入需要 64 位十六进制 sha256（插件不替 Agent 读取未知文件）')
    }
    return {
      kind: 'file',
      path: input.path,
      sha256: input.sha256.toLowerCase(),
      ...(Number.isInteger(input.bytes) && input.bytes >= 0 ? { bytes: input.bytes } : {}),
    }
  }
  if (input.kind === 'parameter') {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) {
      throw inputError('parameter 输入缺少有效 name')
    }
    if (!Object.prototype.hasOwnProperty.call(input, 'value') || input.value === undefined) {
      throw inputError('parameter 输入缺少 value')
    }
    try { JSON.stringify(input.value) } catch { throw inputError('parameter value 必须是可序列化的 JSON 值') }
    return { kind: 'parameter', name: input.name.trim(), value: input.value }
  }
  throw inputError(`不支持的输入 kind：${input.kind}`)
}

function normalizeEnvironment (environment) {
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
    throw inputError('environment 必须是对象')
  }
  try { return JSON.parse(JSON.stringify(environment)) } catch { throw inputError('environment 必须是可序列化的 JSON 对象') }
}

export function recipeToolDefinitions (getRoot) {
  const store = () => new RecipeStore(getRoot())
  return [{
    name: 'analysis_recipe_register',
    description:
      '可选：为已捕获的计算配方补全输入清单和环境声明，使其可复现性状态更完整。'
      + '从 canvas_trace 的 recipe.id 取得 recipe_id（或传原 calculation_ref）。'
      + 'inputs 支持 result（result_id）、datasource（datasource_id）、file（path + sha256）、parameter（name + value）。'
      + '不会执行或重放代码、不会修改结果或卡片；不调用也不影响任何流程。',
    parameters: {
      type: 'object',
      properties: {
        recipe_id: str('可选。canvas_trace 返回的 recipe.id'),
        calculation_ref: {
          type: 'object',
          additionalProperties: true,
          description: '可选。卡片上的 calculation_ref（session_id + call_id）；与 recipe_id 二选一。',
        },
        inputs: {
          type: 'array',
          maxItems: 50,
          items: { type: 'object', additionalProperties: true },
          description: '输入清单：{kind:"result",result_id} / {kind:"datasource",datasource_id} / {kind:"file",path,sha256} / {kind:"parameter",name,value}',
        },
        environment: {
          type: 'object',
          additionalProperties: true,
          description: '环境声明（可选）：runtime、cwd、timezone、依赖锁等；不要填密钥。',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute (args) {
      try {
        const id = typeof args.recipe_id === 'string' && args.recipe_id
          ? args.recipe_id
          : recipeIdForRef(args.calculation_ref)
        if (!id) throw inputError('需要 recipe_id，或带 session_id/call_id 的 calculation_ref')
        store().get(id) // verify the recipe exists before accepting a manifest
        const patch = {}
        if (args.inputs !== undefined) {
          if (!Array.isArray(args.inputs) || args.inputs.length > 50) throw inputError('inputs 必须是最多 50 项的数组')
          // results/datasources are validated against the local store while normalizing
          patch.inputs = args.inputs.map(input => normalizeInput(getRoot(), input))
        }
        if (args.environment !== undefined) patch.environment = normalizeEnvironment(args.environment)
        if (patch.inputs === undefined && patch.environment === undefined) {
          throw inputError('至少提供 inputs 或 environment')
        }
        const recipe = store().attachManifest(id, patch)
        return JSON.stringify({ ok: true, recipe: recipeSummary(recipe) })
      } catch (error) {
        return JSON.stringify({ ok: false, code: error?.code || 'RECIPE_REGISTER_ERROR', error: error?.message || String(error) })
      }
    },
  }]
}

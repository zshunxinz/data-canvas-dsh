import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { CanvasStore } from '../lib/store.js'
import { DataStore } from '../lib/data-store.js'
import { TraceService } from '../lib/trace-service.js'
import { RecipeStore } from '../lib/recipe-store.js'
import { captureExecution } from '../lib/execution-evidence.js'
import { captureRecipeFromToolResult, queueRecipeCapture, flushRecipeCaptures } from '../lib/recipe-capture.js'
import { recipeIdFor } from '../lib/recipes.js'

async function withRoot (fn) {
  const root = mkdtempSync(join(tmpdir(), 'xc-recipe-'))
  try { return await fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

const evidenceResult = text => ({ isError: false, content: [{ type: 'text', text }] })

test('capture keeps the complete tool arguments and records an output fingerprint', async () => withRoot(async root => {
  const longCode = '# 完整代码\n' + 'print("x")\n'.repeat(5000)
  const exec = {
    agent: { id: 'session-a' },
    callId: 'call-a',
    name: 'execute_python',
    arguments: { code: longCode, timeout: 30 },
    cwd: 'C:\\work',
  }
  const recipe = captureRecipeFromToolResult(root, exec, evidenceResult('answer=42'))

  assert.equal(recipe.id, recipeIdFor('session-a', 'call-a'))
  assert.equal(recipe.format, 'data-canvas-recipe')
  assert.equal(recipe.version, 1)
  assert.equal(recipe.executor.tool, 'execute_python')
  assert.equal(recipe.executor.arguments.code, longCode)
  assert.ok(recipe.executor.arguments.code.length > 12000, 'the recipe must not reuse the 12k display truncation')
  assert.equal(recipe.executor.sha256.length, 64)
  assert.equal(recipe.completeness, 'missing_inputs')
  assert.deepEqual(recipe.missing, ['inputs', 'environment'])
  assert.equal(recipe.outputs.length, 1)
  assert.equal(recipe.outputs[0].kind, 'stdout')
  assert.equal(recipe.outputs[0].sha256.length, 64)
  assert.equal(recipe.outputs[0].bytes, Buffer.byteLength('answer=42'))
  assert.equal(recipe.origin.session_id, 'session-a')

  const onDisk = JSON.parse(readFileSync(new RecipeStore(root).path(recipe.id), 'utf8'))
  assert.equal(onDisk.executor.arguments.code, longCode)
}))

test('unsupported, session-less and failed tool results never produce a recipe', async () => withRoot(async root => {
  const exec = { agent: { id: 'session-b' }, callId: 'call-b', name: 'execute_python', arguments: { code: 'print(1)' } }
  assert.equal(captureRecipeFromToolResult(root, { ...exec, name: 'canvas_list' }, evidenceResult('[]')), null)
  assert.equal(captureRecipeFromToolResult(root, { ...exec, callId: '' }, evidenceResult('1')), null)
  assert.equal(captureRecipeFromToolResult(root, exec, { isError: true, content: [] }), null)
  assert.equal(new RecipeStore(root).listSummaries().length, 0)
}))

test('an existing recipe is immutable: capturing the same execution again keeps the first record', async () => withRoot(async root => {
  const exec = { agent: { id: 'session-c' }, callId: 'call-c', name: 'bash', arguments: { command: 'python calc.py' } }
  const first = captureRecipeFromToolResult(root, exec, evidenceResult('12'))
  const path = new RecipeStore(root).path(first.id)
  const before = readFileSync(path, 'utf8')
  await new Promise(resolve => setTimeout(resolve, 15))
  const second = captureRecipeFromToolResult(root, { ...exec, arguments: { command: 'changed' } }, evidenceResult('99'))
  assert.equal(second.created_at, first.created_at)
  assert.equal(second.executor.arguments.command, 'python calc.py')
  assert.equal(readFileSync(path, 'utf8'), before)
}))

test('queued capture is asynchronous and a write failure never rejects or changes the tool result', async () => withRoot(async root => {
  const exec = { agent: { id: 'session-d' }, callId: 'call-d', name: 'pwsh', arguments: { command: 'python calc.py' } }
  const job = queueRecipeCapture(root, exec, evidenceResult('ok'), { warn () {} })
  assert.equal(existsSync(join(root, 'recipes')), false, 'the result handler must not wait for recipe I/O')
  await flushRecipeCaptures()
  const saved = await job
  assert.ok(saved)
  assert.ok(existsSync(new RecipeStore(root).path(saved.id)))

  const blockedRoot = mkdtempSync(join(tmpdir(), 'xc-recipe-blocked-'))
  try {
    writeFileSync(join(blockedRoot, 'recipes'), 'not a directory')
    const warnings = []
    const failed = await queueRecipeCapture(blockedRoot, { ...exec, callId: 'call-failing' }, evidenceResult('ok'), { warn (message) { warnings.push(message) } })
    assert.equal(failed, null)
    assert.ok(warnings.length > 0)
  } finally { rmSync(blockedRoot, { recursive: true, force: true }) }
}))

test('a trace exposes a safe recipe summary for calculation_ref without changing the old evidence fallback', async () => withRoot(async root => {
  const secretCode = 'print("CODE_MUST_NOT_LEAK_IN_SUMMARY")'
  const exec = {
    agent: { id: 'session-e' },
    callId: 'call-e',
    name: 'execute_python',
    arguments: { code: secretCode },
  }
  const result = evidenceResult('42')
  captureRecipeFromToolResult(root, exec, result)
  captureExecution(root, exec, result)
  const store = new CanvasStore(root)
  const canvas = store.createCanvas({
    name: '配方溯源',
    cards: [{
      type: 'text',
      title: '外部计算',
      text_content: '42',
      dataset: 'sales.csv',
      query: '自行计算',
      calculation_ref: { session_id: 'session-e', call_id: 'call-e' },
    }],
  })
  const trace = await new TraceService(root).read(canvas.id, canvas.cards[0].id)

  assert.equal(trace.calculation.kind, 'execution')
  assert.equal(trace.calculation.status, 'pending')
  assert.match(trace.calculation.method, /CODE_MUST_NOT_LEAK_IN_SUMMARY/)
  assert.equal(trace.recipe.id, recipeIdFor('session-e', 'call-e'))
  assert.equal(trace.recipe.tool, 'execute_python')
  assert.equal(trace.recipe.completeness, 'missing_inputs')
  assert.equal(trace.recipe.outputs[0].sha256.length, 64)
  assert.ok(!JSON.stringify(trace.recipe).includes('CODE_MUST_NOT_LEAK_IN_SUMMARY'), 'the model-facing summary must not contain the code')

  mkdirSync(join(root, 'recipes'), { recursive: true })
  writeFileSync(join(root, 'recipes', `${recipeIdFor('legacy', 'call')}.json`), JSON.stringify({ format: 'data-canvas-recipe', version: 999 }))
  assert.throws(() => new RecipeStore(root).get(recipeIdFor('legacy', 'call')), { code: 'CORRUPT_RECIPE' })

  const legacyCanvas = store.createCanvas({ name: '旧卡', cards: [{ type: 'text', title: '无引用', text_content: 'x' }] })
  const legacy = await new TraceService(root).read(legacyCanvas.id, legacyCanvas.cards[0].id)
  assert.equal(legacy.recipe, null)
}))

test('a datasource_query result records a complete query recipe and a result-to-canvas card resolves it', async () => withRoot(async root => {
  const data = new DataStore(root)
  const source = await data.import({
    name: '区域销售',
    filename: 'sales.csv',
    content_base64: Buffer.from('region,amount\nA,10\nA,20\nB,7\n').toString('base64'),
  })
  const query = {
    group_by: ['region'],
    metrics: [{ op: 'sum', column: 'amount', as: 'total' }],
    order_by: [{ column: 'total', direction: 'desc' }],
    limit: 100,
  }
  const result = data.query(source.id, query)
  const exec = {
    agent: { id: 'session-q' },
    callId: 'call-q',
    name: 'datasource_query',
    arguments: { datasource_id: source.id, query },
  }
  const toolText = JSON.stringify({ ok: true, result: { ...result, rows: result.rows.slice(0, 20) } })
  const recipe = captureRecipeFromToolResult(root, exec, evidenceResult(toolText))

  assert.equal(recipe.executor.kind, 'plugin-query')
  assert.equal(recipe.executor.tool, 'datasource_query')
  assert.equal(recipe.completeness, 'complete')
  assert.deepEqual(recipe.missing, [])
  assert.equal(recipe.inputs.find(input => input.kind === 'datasource').content_hash, source.content_hash)
  assert.deepEqual(recipe.inputs.find(input => input.kind === 'parameter').value, result.query)
  assert.equal(recipe.outputs[0].kind, 'result')
  assert.equal(recipe.outputs[0].result_id, result.id)
  assert.equal(recipe.outputs[0].result_hash, result.result_hash)

  const recipes = new RecipeStore(root)
  assert.equal(recipes.summaryForResult(result.id).id, recipe.id)

  const store = new CanvasStore(root)
  const canvas = store.createCanvas({ name: '查询结果关联' })
  const added = data.addToCanvas(store, { result_id: result.id, canvas_id: canvas.id, type: 'table', title: '区域汇总' })
  const trace = await new TraceService(root).read(canvas.id, added.card_id)
  assert.equal(trace.recipe.id, recipe.id)
  assert.equal(trace.recipe.completeness, 'complete')
  assert.ok(trace.recipe.inputs.some(input => input.kind === 'datasource' && input.content_hash === source.content_hash))
  assert.equal(trace.recipe.outputs[0].result_id, result.id)
}))

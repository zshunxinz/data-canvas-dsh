import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { CanvasStore } from '../lib/store.js'
import { DataStore } from '../lib/data-store.js'
import { TraceService } from '../lib/trace-service.js'
import { RecipeStore } from '../lib/recipe-store.js'
import { captureRecipeFromToolResult } from '../lib/recipe-capture.js'
import { recipeToolDefinitions } from '../lib/recipe-tools.js'

async function withRoot (fn) {
  const root = mkdtempSync(join(tmpdir(), 'xc-recipe-register-'))
  try { return await fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

const evidenceResult = text => ({ isError: false, content: [{ type: 'text', text }] })
const callTool = async (tool, args) => JSON.parse(await tool.execute(args))

test('optional manifest fills inputs and environment without changing captured code or outputs', async () => withRoot(async root => {
  const code = 'print("计算")'
  const exec = {
    agent: { id: 'session-r' },
    callId: 'call-r',
    name: 'execute_python',
    arguments: { code },
  }
  const base = captureRecipeFromToolResult(root, exec, evidenceResult('42'))
  assert.equal(base.completeness, 'missing_inputs')

  const data = new DataStore(root)
  const source = await data.import({
    name: 'sales',
    filename: 'sales.csv',
    content_base64: Buffer.from('region,amount\nA,10\nB,7\n').toString('base64'),
  })
  const result = data.query(source.id, { select: ['region'], limit: 10 })
  const [tool] = recipeToolDefinitions(() => root)
  const registered = await callTool(tool, {
    recipe_id: base.id,
    inputs: [
      { kind: 'datasource', datasource_id: source.id },
      { kind: 'result', result_id: result.id },
      { kind: 'file', path: 'inputs/orders.csv', sha256: 'A'.repeat(64) },
      { kind: 'parameter', name: 'period', value: '2026-11' },
    ],
    environment: { runtime: { python: '3.13.x' }, cwd: 'C:/work' },
  })
  assert.equal(registered.ok, true)
  assert.equal(registered.recipe.completeness, 'complete')
  assert.deepEqual(registered.recipe.missing, [])
  assert.equal(registered.recipe.inputs.length, 4)

  const stored = new RecipeStore(root).get(base.id)
  assert.equal(stored.executor.arguments.code, code)
  assert.equal(stored.completeness, 'complete')
  assert.equal(stored.inputs.find(input => input.kind === 'datasource').content_hash, source.content_hash)
  assert.equal(stored.inputs.find(input => input.kind === 'result').result_hash, result.result_hash)
  assert.equal(stored.inputs.find(input => input.kind === 'file').sha256, 'a'.repeat(64))
  assert.equal(stored.inputs.find(input => input.kind === 'parameter').value, '2026-11')
  assert.equal(stored.environment.runtime.python, '3.13.x')
  assert.equal(stored.outputs[0].sha256, base.outputs[0].sha256)

  const canvasStore = new CanvasStore(root)
  const canvas = canvasStore.createCanvas({
    name: '配方登记溯源',
    cards: [{
      type: 'text',
      title: '外部计算',
      text_content: '42',
      dataset: 'sales.csv',
      query: '自行计算',
      calculation_ref: { session_id: 'session-r', call_id: 'call-r' },
    }],
  })
  const trace = await new TraceService(root).read(canvas.id, canvas.cards[0].id)
  assert.equal(trace.recipe.id, base.id)
  assert.equal(trace.recipe.completeness, 'complete')
  assert.equal(trace.recipe.inputs.length, 4)
  assert.ok(!JSON.stringify(trace.recipe).includes(code), 'the summary still excludes the executable code')
}))

test('registration can be incremental and rejects unknown or malformed inputs without touching the recipe', async () => withRoot(async root => {
  captureRecipeFromToolResult(root, {
    agent: { id: 'session-s' },
    callId: 'call-s',
    name: 'bash',
    arguments: { command: 'python calc.py' },
  }, evidenceResult('value=12'))
  const id = new RecipeStore(root).listSummaries()[0].id
  const [tool] = recipeToolDefinitions(() => root)

  const environmentOnly = await callTool(tool, {
    calculation_ref: { session_id: 'session-s', call_id: 'call-s' },
    environment: { runtime: { python: '3.13.x' } },
  })
  assert.equal(environmentOnly.ok, true)
  assert.equal(environmentOnly.recipe.completeness, 'missing_inputs')
  assert.deepEqual(environmentOnly.recipe.missing, ['inputs'])

  const bad = await callTool(tool, { recipe_id: id, inputs: [{ kind: 'mystery' }] })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'INVALID_RECIPE_INPUT')
  assert.deepEqual(new RecipeStore(root).get(id).missing, ['inputs'])

  const complete = await callTool(tool, {
    recipe_id: id,
    inputs: [{ kind: 'parameter', name: 'scale', value: 2 }],
  })
  assert.equal(complete.ok, true)
  assert.equal(complete.recipe.completeness, 'complete')
  assert.deepEqual(complete.recipe.missing, [])
  assert.equal(complete.recipe.inputs.find(input => input.kind === 'parameter').value, 2)
}))

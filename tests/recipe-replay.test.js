import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { CanvasStore } from '../lib/store.js'
import { DataStore } from '../lib/data-store.js'
import { RecipeStore } from '../lib/recipe-store.js'
import { captureRecipeFromToolResult } from '../lib/recipe-capture.js'
import { RecipeReplayService } from '../lib/recipe-replay.js'
import { createApiHandler } from '../lib/routes.js'

async function withRoot (fn) {
  const root = mkdtempSync(join(tmpdir(), 'xc-recipe-replay-'))
  try { return await fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

const evidenceResult = text => ({ isError: false, content: [{ type: 'text', text }] })

function makeReq (method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080' }
  return req
}

function makeRes () {
  const res = {
    statusCode: null,
    headers: null,
    chunks: [],
    writeHead (status, headers) { this.statusCode = status; this.headers = headers },
    end (chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)) },
  }
  res.json = () => JSON.parse(Buffer.concat(res.chunks).toString('utf8'))
  return res
}

async function request (handler, method, url, body) {
  const res = makeRes()
  await handler(makeReq(method, url, body), res)
  return res
}

async function waitForRun (read, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  let value
  while (Date.now() < deadline) {
    value = read()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`run did not settle: ${JSON.stringify(value)}`)
}

async function queryFixture (root) {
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
  const first = data.query(source.id, query)
  const recipe = captureRecipeFromToolResult(root, {
    agent: { id: 'session-query-replay' },
    callId: 'call-query-replay',
    name: 'datasource_query',
    arguments: { datasource_id: source.id, query },
  }, evidenceResult(JSON.stringify({ ok: true, result: { ...first, rows: first.rows.slice(0, 20) } })))
  return { data, source, first, recipe }
}

test('a query recipe replays in a worker, creates a new result and verifies the baseline', async () => withRoot(async root => {
  const { data, first, recipe } = await queryFixture(root)
  const service = new RecipeReplayService(root)
  const started = await service.start(recipe.id)
  assert.equal(started.status, 'running')
  assert.equal(started.executor, 'query')
  const finished = await waitForRun(() => service.getRun(started.id), run => run.status !== 'running')
  assert.equal(finished.status, 'succeeded')
  assert.equal(finished.match, 'same')
  assert.ok(finished.result_id)
  assert.notEqual(finished.result_id, first.id)
  assert.equal(data.result(finished.result_id).result_hash, first.result_hash)
  assert.ok(data.result(first.id), 'the old result stays readable')
  assert.equal(service.listRuns(recipe.id).length, 1)
  assert.equal(new RecipeStore(root).summaryForResult(finished.result_id).id, recipe.id, 'the replay result stays traceable to the recipe')
}))

test('an Agent recipe is delegated as a prompt and its captured output is verified', async () => withRoot(async root => {
  const code = 'print("重放")'
  const exec = { agent: { id: 'session-replay-agent' }, callId: 'calc-call', name: 'execute_python', arguments: { code } }
  const result = evidenceResult('42')
  const base = captureRecipeFromToolResult(root, exec, result)
  new RecipeStore(root).attachManifest(base.id, {
    inputs: [{ kind: 'parameter', name: 'period', value: '2026-11' }],
    environment: { runtime: { python: '3.13.x' } },
  })
  const prompts = []
  const sessionController = {
    async prompt (request, signal) {
      assert.equal(signal.aborted, false)
      prompts.push(request)
      return { accepted: true }
    },
  }
  const service = new RecipeReplayService(root, { sessionController })
  const started = await service.start(base.id, { session_id: 'session-replay-agent' })
  assert.equal(started.status, 'running')
  assert.equal(started.executor, 'agent')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-replay-agent')
  assert.equal(prompts[0].mode, 'queue')
  assert.equal(prompts[0].content[0].type, 'text')
  assert.match(prompts[0].content[0].text, /execute_python/)
  assert.ok(prompts[0].content[0].text.includes('重放'))
  assert.match(prompts[0].content[0].text, new RegExp(started.id))

  const replayExec = { agent: { id: 'session-replay-agent' }, callId: 'replay-call', name: 'execute_python', arguments: { code } }
  const same = service.observeToolResult(replayExec, evidenceResult('42'))
  assert.equal(same.status, 'succeeded')
  assert.equal(same.match, 'same')
  assert.equal(same.observed.sha256.length, 64)

  const second = await service.start(base.id, { session_id: 'session-replay-agent' })
  const different = service.observeToolResult(replayExec, evidenceResult('43'))
  assert.equal(different.id, second.id, 'observe matches the active run')
  assert.equal(different.status, 'succeeded')
  assert.equal(different.match, 'different')
  assert.equal(service.getRun(second.id).match, 'different')

  const incomplete = captureRecipeFromToolResult(root, {
    agent: { id: 'session-incomplete' }, callId: 'call-incomplete', name: 'bash', arguments: { command: 'python x.py' },
  }, evidenceResult('1'))
  await assert.rejects(service.start(incomplete.id), { code: 'RECIPE_NOT_COMPLETE' })
}))

test('the owner HTTP route starts and reads a query replay', async () => withRoot(async root => {
  const { recipe } = await queryFixture(root)
  const handler = createApiHandler(() => new CanvasStore(root), '/api/xcharts-canvas')
  const list = await request(handler, 'GET', '/api/xcharts-canvas/recipes')
  assert.equal(list.statusCode, 200)
  assert.ok(list.json().recipes.some(item => item.id === recipe.id))

  const started = await request(handler, 'POST', `/api/xcharts-canvas/recipes/${recipe.id}/replays`, {})
  assert.equal(started.statusCode, 202)
  const run = started.json().run
  assert.equal(run.status, 'running')
  let current
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const res = await request(handler, 'GET', `/api/xcharts-canvas/recipe-replays/${run.id}`)
    assert.equal(res.statusCode, 200)
    current = res.json().run
    if (current.status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(current.status, 'succeeded')
  assert.equal(current.match, 'same')
  assert.ok(current.result_id)
}))

test('a datasource page query records a complete query recipe for its result', async () => withRoot(async root => {
  const data = new DataStore(root)
  const source = await data.import({
    name: '页面查询',
    filename: 'sales.csv',
    content_base64: Buffer.from('region,amount\nA,10\nA,20\nB,7\n').toString('base64'),
  })
  const handler = createApiHandler(() => new CanvasStore(root), '/api/xcharts-canvas')
  const query = {
    group_by: ['region'],
    metrics: [{ op: 'sum', column: 'amount', as: 'total' }],
    order_by: [{ column: 'total', direction: 'desc' }],
    limit: 100,
  }
  const response = await request(handler, 'POST', `/api/xcharts-canvas/datasources/${source.id}/query`, { query })
  assert.equal(response.statusCode, 200)
  const { result } = response.json()
  const recipe = new RecipeStore(root).summaryForResult(result.id)
  assert.ok(recipe, 'the result links to a recipe without an Agent call')
  assert.equal(recipe.executor_kind, 'plugin-query')
  assert.equal(recipe.completeness, 'complete')
  assert.equal(recipe.outputs[0].result_id, result.id)
}))

test('a replay result can update a bound card without losing its previous version', async () => withRoot(async root => {
  const { data, source, first, recipe } = await queryFixture(root)
  const store = new CanvasStore(root)
  const canvas = store.createCanvas({ name: '结果更新' })
  const added = data.addToCanvas(store, {
    result_id: first.id, canvas_id: canvas.id, type: 'table', title: '区域汇总',
  })
  const next = data.query(source.id, {
    group_by: ['region'],
    metrics: [{ op: 'sum', column: 'amount', as: 'total' }],
    filters: [{ column: 'region', op: 'eq', value: 'A' }],
    order_by: [{ column: 'total', direction: 'desc' }],
    limit: 100,
  })
  const before = store.getCardVersion(canvas.id, added.card_id, added.version_id).version.card
  const applied = data.applyResultToCard(store, {
    canvas_id: canvas.id, card_id: added.card_id, result_id: next.id, expected_revision: 2,
  })
  assert.equal(applied.revision, 3)
  assert.equal(applied.card.binding.result_id, next.id)
  assert.deepEqual(applied.card.table_data.rows, next.rows)
  assert.match(applied.card.source.query, new RegExp(next.id))
  assert.deepEqual(store.getCardVersion(canvas.id, added.card_id, added.version_id).version.card.table_data.rows, before.table_data.rows)
  assert.equal(new RecipeStore(root).summaryForResult(next.id), null, 'a direct result update does not invent a recipe link')
  assert.equal(recipe.id.length > 0, true)

  const partial = data.query(source.id, { group_by: ['region'], metrics: [{ op: 'sum', column: 'amount', as: 'total' }], limit: 1 })
  assert.throws(() => data.applyResultToCard(store, {
    canvas_id: canvas.id, card_id: added.card_id, result_id: partial.id, expected_revision: 3,
  }), { code: 'RESULT_INCOMPLETE' })

  const restored = store.undo(canvas.id, 3).canvas
  const restoredCard = restored.cards.find(card => card.id === added.card_id)
  assert.equal(restoredCard.binding.result_id, first.id)
  assert.deepEqual(restoredCard.table_data.rows, first.rows)
}))

test('the lean canvas route omits lineage while preserving the render payload', async () => withRoot(async root => {
  const store = new CanvasStore(root)
  const canvas = store.createCanvas({ name: '轻量画布', cards: [{ type: 'text', title: '说明', text_content: 'v1' }] })
  store.updateCard(canvas.id, canvas.cards[0].id, { text_content: 'v2' })
  const handler = createApiHandler(() => new CanvasStore(root), '/api/xcharts-canvas')
  const full = await request(handler, 'GET', `/api/xcharts-canvas/canvases/${canvas.id}`)
  const lean = await request(handler, 'GET', `/api/xcharts-canvas/canvases/${canvas.id}?view=lean`)
  assert.equal(full.statusCode, 200)
  assert.equal(lean.statusCode, 200)
  assert.ok(full.json().lineage)
  assert.equal(lean.json().lineage, undefined)
  assert.deepEqual(lean.json().cards.map(card => card.id), full.json().cards.map(card => card.id))
  assert.equal(lean.json().revision, full.json().revision)
}))

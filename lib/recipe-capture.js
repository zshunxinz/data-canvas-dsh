/**
 * Capture completed Agent computations as replayable recipe records.
 *
 * The tools/result observer must stay observation-only: capture is queued with
 * setImmediate, every failure is swallowed after a short log line, and the
 * caller never waits for file I/O or hashing. Phase 1 captures the exact
 * arguments and the stdout fingerprint; inputs and the Agent runtime are
 * explicitly marked missing until an explicit manifest/registration exists.
 */

import { RecipeStore } from './recipe-store.js'
import { DataStore } from './data-store.js'
import { AGENT_TOOL_NAMES, QUERY_TOOL_NAMES, RECIPE_FORMAT, RECIPE_TOOL_NAMES, RECIPE_VERSION, recipeIdFor, sha256, stableStringify } from './recipes.js'
import { redactEvidence } from './execution-evidence.js'

const PREVIEW_CHARS = 2000

export function recipeResultText (result) {
  if (typeof result?.content === 'string') return result.content
  if (!Array.isArray(result?.content)) return ''
  return result.content
    .filter(part => part && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

function observedEnvironment (exec) {
  return {
    scope: 'same-dsh-install',
    observed: {
      host_node: process.version,
      platform: process.platform,
      arch: process.arch,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    },
    cwd: typeof exec?.cwd === 'string' ? exec.cwd : null,
  }
}

function parseToolPayload (text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

function captureAgentRecipe (store, base, args, text) {
  const missing = ['inputs', 'environment']
  if (args === null) missing.unshift('arguments')
  const preview = redactEvidence(text).slice(0, PREVIEW_CHARS)
  return store.save({
    ...base,
    title: `${base.origin.tool} 计算配方`,
    executor: {
      kind: 'agent-tool',
      tool: base.origin.tool,
      arguments: args,
      sha256: sha256(stableStringify(args)),
    },
    inputs: [],
    outputs: text === ''
      ? []
      : [{
          kind: 'stdout',
          sha256: sha256(text),
          bytes: Buffer.byteLength(text),
          preview,
          preview_truncated: preview.length >= PREVIEW_CHARS,
        }],
    completeness: 'missing_inputs',
    missing,
  })
}

function saveQueryRecipe (root, store, base, args, result, { readSource = true } = {}) {
  if (!result || typeof result !== 'object' || typeof result.id !== 'string'
    || !/^[a-f0-9-]{36}$/.test(result.id)) return null

  let source = null
  const sourceId = args?.datasource_id ?? result.source_id ?? null
  if (readSource && typeof sourceId === 'string') {
    try { source = new DataStore(root).get(sourceId) } catch { /* a result can still be indexed by its hash */ }
  }
  const sourceHash = result.source_hash ?? source?.content_hash ?? null
  const spec = result.query ?? (args?.query && typeof args.query === 'object'
    ? args.query
    : args?.sql ? { sql: args.sql, ...(args.limit === undefined ? {} : { limit: args.limit }) } : null)
  const inputs = []
  if (typeof sourceId === 'string') {
    inputs.push({
      kind: 'datasource',
      datasource_id: sourceId,
      content_hash: sourceHash,
      ...(source?.name ? { name: source.name } : result.source_name ? { name: result.source_name } : {}),
      ...(source?.kind ? { source_kind: source.kind } : result.source_kind ? { source_kind: result.source_kind } : {}),
    })
  }
  if (spec !== null && spec !== undefined) inputs.push({ kind: 'parameter', name: 'spec', value: spec })

  const rowCount = Number.isInteger(result.materialized_rows)
    ? result.materialized_rows
    : Number.isInteger(result.total_rows)
      ? result.total_rows
      : Array.isArray(result.rows) ? result.rows.length : null
  const output = {
    kind: 'result',
    result_id: result.id,
    result_hash: result.result_hash ?? null,
    source_hash: sourceHash,
    row_count: rowCount,
    coverage: result.coverage ?? null,
  }
  const missing = []
  if (!sourceHash) missing.push('source_hash')
  if (!result.result_hash) missing.push('result_hash')
  if (!spec) missing.push('spec')
  const recipe = store.save({
    ...base,
    title: `${base.origin.tool} 查询配方`,
    executor: {
      kind: 'plugin-query',
      tool: base.origin.tool,
      arguments: args,
      sha256: sha256(stableStringify(args)),
    },
    inputs,
    outputs: [output],
    completeness: missing.length ? 'missing_inputs' : 'complete',
    missing,
  })
  store.linkResult(result.id, recipe.id)
  return recipe
}

function captureQueryRecipe (root, store, base, args, text) {
  const payload = parseToolPayload(text)
  if (!payload || payload.ok !== true) return null
  return saveQueryRecipe(root, store, base, args, payload.result)
}

/**
 * Record a query made directly from the datasource page, so its result card
 * can use the same deterministic "重新计算" path as an Agent query.
 */
export function captureQueryResultRecipe (root, result, { tool = 'datasource_query', sessionId = 'local-ui', callId = null, args = null } = {}) {
  if (!result || typeof result !== 'object' || typeof result.id !== 'string') return null
  const store = new RecipeStore(root)
  const id = recipeIdFor(sessionId, callId || result.id)
  if (store.has(id)) return store.get(id)
  const base = {
    format: RECIPE_FORMAT,
    version: RECIPE_VERSION,
    id,
    created_at: result.created_at ?? new Date().toISOString(),
    environment: observedEnvironment(null),
    determinism: { network: 'unknown', clock: 'unknown', random_seed: null },
    origin: { session_id: sessionId, call_id: callId || result.id, tool },
  }
  const recordedArgs = args ?? {
    datasource_id: result.source_id,
    ...(result.query && typeof result.query === 'object' && typeof result.query.sql === 'string'
      ? { sql: result.query.sql, ...(result.query.limit === undefined ? {} : { limit: result.query.limit }) }
      : { query: result.query }),
  }
  return saveQueryRecipe(root, store, base, recordedArgs, result, { readSource: false })
}

/**
 * Build and persist a recipe for one completed supported tool call.
 * Returns null when the event is not a supported, successful Agent computation.
 */
export function captureRecipeFromToolResult (root, exec, result) {
  const sessionId = exec?.agent?.id == null ? '' : String(exec.agent.id)
  const callId = exec?.callId == null ? '' : String(exec.callId)
  const tool = exec?.name == null ? '' : String(exec.name)
  if (!sessionId || !callId || !RECIPE_TOOL_NAMES.includes(tool)) return null
  if (result?.isError) return null

  const store = new RecipeStore(root)
  const id = recipeIdFor(sessionId, callId)
  if (store.has(id)) return store.get(id)

  const args = exec.arguments === undefined ? null : exec.arguments
  const text = recipeResultText(result)
  const base = {
    format: RECIPE_FORMAT,
    version: RECIPE_VERSION,
    id,
    created_at: new Date().toISOString(),
    environment: observedEnvironment(exec),
    determinism: { network: 'unknown', clock: 'unknown', random_seed: null },
    origin: { session_id: sessionId, call_id: callId, tool },
  }
  if (QUERY_TOOL_NAMES.includes(tool)) return captureQueryRecipe(root, store, base, args, text)
  if (AGENT_TOOL_NAMES.includes(tool)) return captureAgentRecipe(store, base, args, text)
  return null
}

const pending = new Set()

/**
 * Queue capture without making the tools/result handler wait. The returned
 * promise resolves to the recipe (or null); it never rejects.
 */
export function queueRecipeCapture (root, exec, result, logger) {
  const job = new Promise(resolve => setImmediate(resolve))
    .then(() => captureRecipeFromToolResult(root, exec, result))
    .catch(error => {
      try {
        logger?.warn?.(`[data-canvas-dsh] recipe capture unavailable: ${error?.code || 'WRITE_ERROR'}`)
      } catch { /* logging must never change the observed tool result */ }
      return null
    })
  pending.add(job)
  job.then(() => pending.delete(job), () => pending.delete(job))
  return job
}

/** Wait for queued captures; used by tests and shutdown helpers. */
export async function flushRecipeCaptures () {
  while (pending.size > 0) await Promise.allSettled([...pending])
}

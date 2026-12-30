/**
 * Replayable analysis recipes (docs/replayable-analysis-assets-plan-2026-12-24.md).
 *
 * A recipe records one completed Agent tool calculation: the exact tool
 * arguments (including the full code/command), the output fingerprint and what
 * is still missing. Recipes are immutable sidecar data; they never change the
 * canvas, result or backup format and never execute code themselves.
 */

import { createHash } from 'node:crypto'

export const RECIPE_FORMAT = 'data-canvas-recipe'
export const RECIPE_VERSION = 1
export const AGENT_TOOL_NAMES = ['execute_python', 'bash', 'pwsh']
export const QUERY_TOOL_NAMES = ['datasource_query']
export const RECIPE_TOOL_NAMES = [...AGENT_TOOL_NAMES, ...QUERY_TOOL_NAMES]
export const RECIPE_TOOLS = new Set(RECIPE_TOOL_NAMES)
export const RECIPE_ID_PATTERN = /^rcp_[a-f0-9]{32}$/

export class RecipeError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'RecipeError'
    this.code = code
  }
}

export function sha256 (value) {
  return createHash('sha256').update(value).digest('hex')
}

/** JSON with recursively sorted object keys, so equal arguments always hash alike. */
export function stableStringify (value) {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export const isRecipeId = value => typeof value === 'string' && RECIPE_ID_PATTERN.test(value)

/** The stable key shared with execution evidence: session + call. */
export function recipeIdFor (sessionId, callId) {
  return `rcp_${sha256(`${String(sessionId)}\n${String(callId)}`).slice(0, 32)}`
}

export function recipeIdForRef (ref) {
  if (!ref || typeof ref !== 'object') return null
  if (typeof ref.session_id !== 'string' || !ref.session_id) return null
  if (typeof ref.call_id !== 'string' || !ref.call_id) return null
  return recipeIdFor(ref.session_id, ref.call_id)
}

/** Validate the minimal shape we rely on; unknown future fields are preserved. */
export function normalizeRecipe (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RecipeError('INVALID_RECIPE', 'recipe must be an object')
  }
  if (value.format !== RECIPE_FORMAT) {
    throw new RecipeError('UNSUPPORTED_RECIPE', 'unsupported recipe format')
  }
  if (value.version !== RECIPE_VERSION) {
    throw new RecipeError('UNSUPPORTED_RECIPE', `unsupported recipe version: ${String(value.version)}`)
  }
  if (!isRecipeId(value.id)) throw new RecipeError('INVALID_RECIPE', 'invalid recipe id')
  const executor = value.executor
  const expectedKind = executor?.tool && AGENT_TOOL_NAMES.includes(executor.tool)
    ? 'agent-tool'
    : executor?.tool && QUERY_TOOL_NAMES.includes(executor.tool)
      ? 'plugin-query'
      : null
  if (!executor || typeof executor !== 'object' || expectedKind === null || executor.kind !== expectedKind) {
    throw new RecipeError('INVALID_RECIPE', 'recipe executor must be a supported Agent tool or plugin query')
  }
  if (!Array.isArray(value.inputs) || !Array.isArray(value.outputs)) {
    throw new RecipeError('INVALID_RECIPE', 'recipe inputs and outputs must be arrays')
  }
  if (!value.origin || typeof value.origin !== 'object'
    || typeof value.origin.session_id !== 'string' || typeof value.origin.call_id !== 'string') {
    throw new RecipeError('INVALID_RECIPE', 'recipe origin is incomplete')
  }
  return value
}

/**
 * Model/trace-safe summary: no code, no raw arguments and no output preview.
 * The browser UI can later read the full owner-only recipe through its own API.
 */
export function recipeSummary (recipe) {
  const summarizeInput = input => {
    if (!input || typeof input !== 'object' || typeof input.kind !== 'string') return null
    const summary = { kind: input.kind }
    for (const key of [
      'name', 'datasource_id', 'result_id', 'result_hash', 'content_hash',
      'source_id', 'source_hash', 'path', 'sha256', 'value', 'source_kind',
      'database', 'format', 'limit', 'timeout_ms',
    ]) {
      if (input[key] !== undefined) summary[key] = input[key]
    }
    return summary
  }
  return {
    id: recipe.id,
    title: recipe.title ?? null,
    created_at: recipe.created_at ?? null,
    tool: recipe.executor?.tool ?? null,
    executor_kind: recipe.executor?.kind ?? null,
    completeness: recipe.completeness ?? 'unsupported',
    missing: Array.isArray(recipe.missing) ? [...recipe.missing] : [],
    arguments_sha256: recipe.executor?.sha256 ?? null,
    input_count: Array.isArray(recipe.inputs) ? recipe.inputs.length : 0,
    inputs: (Array.isArray(recipe.inputs) ? recipe.inputs : []).map(summarizeInput).filter(Boolean),
    environment: recipe.environment && typeof recipe.environment === 'object'
      ? {
          scope: recipe.environment.scope ?? null,
          observed: recipe.environment.observed && typeof recipe.environment.observed === 'object'
            ? { ...recipe.environment.observed }
            : null,
          cwd: typeof recipe.environment.cwd === 'string' ? recipe.environment.cwd : null,
        }
      : null,
    outputs: (Array.isArray(recipe.outputs) ? recipe.outputs : []).map(output => {
      const summary = {
        kind: output.kind ?? null,
        sha256: output.sha256 ?? null,
        bytes: Number.isFinite(output.bytes) ? output.bytes : null,
      }
      for (const key of ['result_id', 'result_hash', 'source_hash', 'row_count', 'coverage']) {
        if (output[key] !== undefined) summary[key] = output[key]
      }
      return summary
    }),
    determinism: recipe.determinism && typeof recipe.determinism === 'object'
      ? { ...recipe.determinism }
      : null,
    origin: recipe.origin && typeof recipe.origin === 'object'
      ? { session_id: String(recipe.origin.session_id), call_id: String(recipe.origin.call_id), tool: recipe.origin.tool ?? null }
      : null,
  }
}

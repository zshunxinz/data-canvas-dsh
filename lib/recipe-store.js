/**
 * Atomic, immutable sidecar storage for replayable recipes.
 *
 * Recipes live in <root>/recipes/<id>.json. They are deliberately separate
 * from canvases, datasources, results and backups: older plugin versions ignore
 * the directory and no existing format or hash changes.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

import { CanvasError } from './store.js'
import { isRecipeId, normalizeRecipe, recipeIdForRef, recipeSummary, stableStringify, RECIPE_ID_PATTERN } from './recipes.js'

export class RecipeStore {
  constructor (root) {
    if (!root) throw new CanvasError('INVALID_ROOT', 'recipe store requires a root directory')
    this.root = root
    this.dir = join(root, 'recipes')
  }

  path (id) {
    if (!isRecipeId(id)) throw new CanvasError('INVALID_RECIPE_ID', 'invalid recipe id')
    return join(this.dir, `${id}.json`)
  }

  has (id) {
    try { return existsSync(this.path(id)) } catch { return false }
  }

  readBase (id) {
    const path = this.path(id)
    if (!existsSync(path)) throw new CanvasError('RECIPE_NOT_FOUND', `recipe not found: ${id}`)
    let value
    try { value = JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
      throw new CanvasError('CORRUPT_RECIPE', `recipe cannot be read: ${id}: ${error.message}`)
    }
    try { return normalizeRecipe(value) } catch (error) {
      throw new CanvasError('CORRUPT_RECIPE', `recipe is malformed: ${id}: ${error.message}`)
    }
  }

  manifestPath (id) {
    this.path(id)
    return join(this.root, 'recipe-manifests', `${id}.json`)
  }

  readManifest (id) {
    const path = this.manifestPath(id)
    if (!existsSync(path)) return null
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch { return null }
  }

  static mergeInputs (baseInputs, extraInputs) {
    const merged = Array.isArray(baseInputs) ? [...baseInputs] : []
    const seen = new Set(merged.map(input => stableStringify(input)))
    for (const input of Array.isArray(extraInputs) ? extraInputs : []) {
      const key = stableStringify(input)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(input)
    }
    return merged
  }

  applyManifest (base, manifest) {
    if (!manifest) return base
    const inputs = RecipeStore.mergeInputs(base.inputs, manifest.inputs)
    const envPatch = manifest.environment && typeof manifest.environment === 'object' && !Array.isArray(manifest.environment)
      ? manifest.environment
      : {}
    const environment = Object.keys(envPatch).length > 0
      ? { ...(base.environment && typeof base.environment === 'object' ? base.environment : {}), ...envPatch }
      : base.environment
    const missing = (Array.isArray(base.missing) ? base.missing : []).filter(key => {
      if (key === 'inputs' && inputs.length > 0) return false
      if (key === 'environment' && Object.keys(envPatch).length > 0) return false
      return true
    })
    let completeness = base.completeness
    if (missing.length === 0) completeness = 'complete'
    else if (missing.includes('arguments')) completeness = 'missing_arguments'
    else if (missing.includes('inputs')) completeness = 'missing_inputs'
    else if (missing.includes('environment')) completeness = 'missing_environment'
    return { ...base, inputs, environment, missing, completeness }
  }

  get (id) {
    return this.applyManifest(this.readBase(id), this.readManifest(id))
  }

  /**
   * Attach an optional, additive manifest (inputs/environment) without modifying
   * the immutable captured tool arguments or stdout fingerprint.
   */
  attachManifest (id, patch = {}) {
    const base = this.readBase(id)
    const existing = this.readManifest(id) || {}
    const next = { ...existing }
    if (patch.inputs !== undefined) {
      if (!Array.isArray(patch.inputs)) throw new CanvasError('INVALID_RECIPE_MANIFEST', 'recipe inputs must be an array')
      for (const input of patch.inputs) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.kind !== 'string') {
          throw new CanvasError('INVALID_RECIPE_MANIFEST', 'recipe input must carry a kind')
        }
      }
      next.inputs = RecipeStore.mergeInputs(existing.inputs, patch.inputs)
    }
    if (patch.environment !== undefined) {
      if (!patch.environment || typeof patch.environment !== 'object' || Array.isArray(patch.environment)) {
        throw new CanvasError('INVALID_RECIPE_MANIFEST', 'recipe environment must be an object')
      }
      next.environment = { ...(existing.environment && typeof existing.environment === 'object' ? existing.environment : {}), ...patch.environment }
    }
    const merged = this.applyManifest(base, next)
    if (stableStringify(existing) === stableStringify(next)) return merged
    next.recipe_id = id
    next.updated_at = new Date().toISOString()
    const path = this.manifestPath(id)
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx' })
      renameSync(tmp, path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best effort */ }
      throw error
    }
    return this.get(id)
  }

  /** Recipes are immutable. Re-capturing the same execution returns the first record. */
  save (recipe) {
    normalizeRecipe(recipe)
    const path = this.path(recipe.id)
    if (existsSync(path)) return this.get(recipe.id)
    mkdirSync(this.dir, { recursive: true })
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(recipe, null, 2), { encoding: 'utf8', flag: 'wx' })
      if (existsSync(path)) return this.get(recipe.id)
      renameSync(tmp, path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best effort */ }
      throw error
    }
    return recipe
  }

  resultLinkPath (resultId) {
    if (typeof resultId !== 'string' || !/^[a-f0-9-]{36}$/.test(resultId)) {
      throw new CanvasError('INVALID_RESULT_ID', 'invalid result id')
    }
    return join(this.root, 'recipe-links', 'results', `${resultId}.json`)
  }

  /** Index a query result by its producing recipe without touching the immutable result. */
  linkResult (resultId, recipeId) {
    this.path(recipeId)
    const path = this.resultLinkPath(resultId)
    if (existsSync(path)) return
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ result_id: resultId, recipe_id: recipeId }, null, 2), { encoding: 'utf8', flag: 'wx' })
      if (existsSync(path)) return
      renameSync(tmp, path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best effort */ }
      throw error
    }
  }

  recipeIdForResult (resultId) {
    const path = this.resultLinkPath(resultId)
    if (!existsSync(path)) return null
    try {
      const link = JSON.parse(readFileSync(path, 'utf8'))
      return isRecipeId(link?.recipe_id) ? link.recipe_id : null
    } catch { return null }
  }

  summaryForResult (resultId) {
    try {
      const recipeId = this.recipeIdForResult(resultId)
      if (recipeId) return recipeSummary(this.get(recipeId))
    } catch { /* fall through to the slow lookup for unlinked results */ }
    try {
      return this.listSummaries().find(summary => summary.outputs.some(output => output.result_id === resultId)) ?? null
    } catch { return null }
  }

  /**
   * Lookup by an existing card calculation_ref. Missing/corrupt sidecars never
   * break trace reads: the old evidence remains the fallback.
   */
  summaryForRef (ref) {
    const id = recipeIdForRef(ref)
    if (!id) return null
    try { return recipeSummary(this.get(id)) } catch { return null }
  }

  /** Lightweight metadata listing (no code or raw arguments). */
  listSummaries () {
    let entries
    try { entries = readdirSync(this.dir) } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const summaries = []
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      const id = entry.slice(0, -5)
      if (!RECIPE_ID_PATTERN.test(id)) continue
      try { summaries.push(recipeSummary(this.get(id))) } catch { /* skip corrupt/unreadable sidecars */ }
    }
    return summaries.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  }
}

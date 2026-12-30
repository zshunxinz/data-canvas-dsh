/**
 * Query-recipe replay worker. Runs the existing DataStore query outside the
 * DSH host event loop and persists its result through the normal result store.
 */

import { parentPort, workerData } from 'node:worker_threads'
import { DataStore } from './data-store.js'

async function execute ({ root, recipe }) {
  const args = recipe.executor?.arguments && typeof recipe.executor.arguments === 'object'
    ? recipe.executor.arguments
    : {}
  const datasourceInput = (recipe.inputs ?? []).find(input => input?.kind === 'datasource')
  const datasourceId = datasourceInput?.datasource_id ?? args.datasource_id
  if (typeof datasourceId !== 'string' || !datasourceId) throw Object.assign(new Error('查询配方缺少数据源'), { code: 'REPLAY_INPUT_MISSING' })

  const specInput = (recipe.inputs ?? []).find(input => input?.kind === 'parameter' && input.name === 'spec')
  let spec = specInput?.value
  if (!spec) {
    if (args.query && typeof args.query === 'object' && !Array.isArray(args.query)) spec = args.query
    else if (typeof args.sql === 'string') spec = { sql: args.sql, ...(args.limit ? { limit: args.limit } : {}) }
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw Object.assign(new Error('查询配方缺少可执行规格'), { code: 'REPLAY_INPUT_MISSING' })
  }
  const data = new DataStore(root)
  const source = data.get(datasourceId)
  if (source.kind === 'database' && spec.timeout_ms === undefined && Number.isInteger(args.timeout_ms)) {
    spec = { ...spec, timeout_ms: args.timeout_ms }
  }
  const result = await data.query(datasourceId, spec)
  return {
    result_id: result.id,
    result_hash: result.result_hash ?? null,
    source_hash: result.source_hash ?? null,
    row_count: Number.isInteger(result.materialized_rows)
      ? result.materialized_rows
      : Number.isInteger(result.total_rows) ? result.total_rows : result.rows.length,
    coverage: result.coverage ?? null,
  }
}

execute(workerData).then(
  value => parentPort.postMessage({ ok: true, value }),
  error => parentPort.postMessage({ ok: false, error: { code: error?.code || 'REPLAY_FAILED', message: error?.message || String(error) } }),
)

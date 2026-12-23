/**
 * Tells whether npm's latest @deepseek-ai/dsh release is in our verified list.
 *
 * Exit codes:
 *   0 — latest DSH version is listed as verified in docs/compatibility.json
 *   2 — a newer/unverified DSH version exists: run the compatibility checklist
 *   3 — upstream version could not be read
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const registry = 'https://registry.npmjs.org/@deepseek-ai/dsh/latest'

let compatibility
try {
  compatibility = JSON.parse(await readFile(join(root, 'docs', 'compatibility.json'), 'utf8'))
} catch (error) {
  console.error(`[dsh-upstream] cannot read docs/compatibility.json: ${error.message}`)
  process.exit(3)
}

let response
try {
  response = await fetch(registry, { signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
} catch (error) {
  console.error(`[dsh-upstream] cannot read ${registry}: ${error.message}`)
  process.exit(3)
}

const latest = (await response.json())?.version
if (typeof latest !== 'string' || !latest) {
  console.error('[dsh-upstream] upstream response has no version')
  process.exit(3)
}

const verified = (compatibility.verified || [])
  .filter(entry => entry && entry.status === 'verified' && typeof entry.dsh === 'string')
  .map(entry => entry.dsh)
const versions = [...new Set(verified)]
console.log(`[dsh-upstream] npm latest: ${latest}`)
console.log(`[dsh-upstream] verified DSH versions: ${versions.join(', ') || '(none)'}`)

if (!versions.includes(latest)) {
  console.error('[dsh-upstream] NEW OR UNVERIFIED DSH RELEASE: run docs/compatibility.md, then update docs/compatibility.json and the plugin release.')
  process.exit(2)
}

console.log('[dsh-upstream] latest DSH is in the verified list.')

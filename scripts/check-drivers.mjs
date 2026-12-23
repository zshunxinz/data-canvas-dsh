/**
 * Verifies that the database drivers declared in package.json can really load.
 * Run this after installing/upgrading dependencies or when connection tests say
 * a driver is missing. Exit code 1 means DSH needs a dependency reinstall.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// DSH keeps symlink paths while loading a linked plugin. Exercise that exact
// mode in a child process; plain Node resolution can pass even when DSH fails.
if (process.env.DSH_DRIVER_CHECK_CHILD !== '1') {
  const script = fileURLToPath(import.meta.url)
  const result = spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', script], {
    stdio: 'inherit',
    env: { ...process.env, DSH_DRIVER_CHECK_CHILD: '1' },
  })
  if (result.error) {
    console.error(`[driver] cannot start the preserve-symlinks check: ${result.error.message}`)
    process.exit(1)
  }
  process.exit(result.status ?? 1)
}

const checks = [
  ['MySQL', 'mysql2/promise', module => typeof module.createConnection === 'function'],
  ['PostgreSQL', 'pg', module => typeof (module.default?.Client || module.Client) === 'function'],
]

let failed = false
for (const [label, specifier, ready] of checks) {
  try {
    const module = await import(specifier)
    if (!ready(module)) throw new Error('module loaded but its connection API is missing')
    console.log(`[driver] ${label}: OK (${specifier})`)
  } catch (error) {
    failed = true
    console.error(`[driver] ${label}: FAILED (${specifier}) — ${error.message}`)
  }
}

if (failed) {
  console.error('[driver] Dependencies are incomplete. In the plugin directory run: pnpm install --frozen-lockfile, then restart DSH.')
  process.exit(1)
}

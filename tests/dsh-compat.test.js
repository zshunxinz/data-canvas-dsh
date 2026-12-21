import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = name => readFileSync(join(root, name), 'utf8')

test('the package declares the DSH 0.3 runtime contract', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.4')
  assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-tools'], undefined)
})

test('the ECharts chunk uses the DSH 0.3 package-local chunk registration', () => {
  for (const name of ['scripts/build-echarts-chunk.mjs', 'client.echarts.js']) {
    const source = read(name)
    assert.match(source, /id:\s*'data-canvas-dsh',\s*\n\s*chunk:\s*'client\.echarts\.js'/, `${name} must name its owner and chunk`)
    assert.doesNotMatch(source, /id:\s*'data-canvas-dsh\/client\.echarts\.js'/, `${name} must not register the old combined id`)
  }
})

test('the browser-facing prefix route declares required authentication', () => {
  assert.match(read('index.js'), /kind:\s*'prefix'[\s\S]*?auth:\s*'required'/)
})

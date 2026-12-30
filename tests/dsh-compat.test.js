import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = name => readFileSync(join(root, name), 'utf8')

test('the package declares the DSH 0.3/0.4 runtime contract', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.4 || ^0.4.0-rc.2')
  assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-tools'], undefined)
})

test('the ECharts chunk uses the package-local chunk registration', () => {
  for (const name of ['scripts/build-echarts-chunk.mjs', 'client.echarts.js']) {
    const source = read(name)
    assert.match(source, /id:\s*'data-canvas-dsh',\s*\n\s*chunk:\s*'client\.echarts\.js'/, `${name} must name its owner and chunk`)
    assert.doesNotMatch(source, /id:\s*'data-canvas-dsh\/client\.echarts\.js'/, `${name} must not register the old combined id`)
  }
})

test('the browser-facing prefix route declares required authentication', () => {
  assert.match(read('index.js'), /kind:\s*'prefix'[\s\S]*?auth:\s*'required'/)
})

test('the plugin exposes localized display metadata and an icon for DSH', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.version, '0.33.0')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.ok(pkg.files.includes('icon.svg'))
  assert.ok(pkg.files.includes('locale'))
  assert.ok(existsSync(join(root, 'icon.svg')))
  for (const language of ['zh', 'en']) {
    const meta = JSON.parse(read(`locale/${language}.json`)).meta
    assert.ok(meta.title && meta.description, `${language} metadata must be complete`)
    assert.equal(meta.detail, undefined, 'README fallback is used; no incomplete detail document is declared')
  }
  const icon = read('icon.svg')
  assert.match(icon, /^<svg[^>]+width="36"[^>]+height="36"/)
  assert.doesNotMatch(icon, /<script|<style|on\w+\s*=/)
})

test('the verified compatibility matrix covers the current plugin and DSH baseline', () => {
  const pkg = JSON.parse(read('package.json'))
  const matrix = JSON.parse(read('docs/compatibility.json'))
  assert.ok(matrix.verified.some(entry => entry.dsh === '0.4.0-rc.2' && entry.plugin === pkg.version && entry.status === 'verified'))
  assert.match(read('docs/compatibility.md'), /已[验]?证|已验证/)
  assert.match(read('package.json'), /"check:dsh-upstream":\s*"node scripts\/check-dsh-upstream\.mjs"/)
})

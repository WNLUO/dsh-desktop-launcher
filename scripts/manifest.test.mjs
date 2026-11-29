// 文件用途：钉住版本清单的生成与公证回写行为，确保覆盖资产时只改命中那一条。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { generate, markNotarized } from '../scripts/manifest.mjs'

test('生成清单：darwin 标未公证，其它平台不带该字段', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-manifest-'))
  try {
    mkdirSync(path.join(dir, 'assets', 'darwin-arm64'), { recursive: true })
    mkdirSync(path.join(dir, 'assets', 'win32-x64'), { recursive: true })
    writeFileSync(path.join(dir, 'assets', 'darwin-arm64', 'DSH Launcher_1.0_aarch64.dmg'), 'mac')
    writeFileSync(path.join(dir, 'assets', 'win32-x64', 'b.msi'), 'win')
    const out = path.join(dir, 'manifest.json')
    const m = generate(path.join(dir, 'assets'), out, '1.2.3')
    assert.equal(m.version, '1.2.3')
    assert.equal(m.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].notarized, false)
    assert.equal('notarized' in m.assets['win32-x64/b.msi'], false)
    assert.match(m.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].sha256, /^[0-9a-f]{64}$/)
    assert.equal(m.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].downloadName, 'DSH.Launcher_1.0_aarch64.dmg')
    assert.equal(m.assets['win32-x64/b.msi'].downloadName, 'b.msi')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('公证回写：只改命中资产的 sha256 与标记，其它资产原样', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-manifest-'))
  try {
    mkdirSync(path.join(dir, 'assets', 'darwin-arm64'), { recursive: true })
    mkdirSync(path.join(dir, 'assets', 'launcher-linux-x64'), { recursive: true })
    const mac = path.join(dir, 'assets', 'darwin-arm64', 'DSH Launcher_1.0_aarch64.dmg')
    writeFileSync(mac, 'before')
    writeFileSync(path.join(dir, 'assets', 'launcher-linux-x64', 'b.deb'), 'linux')
    const out = path.join(dir, 'manifest.json')
    generate(path.join(dir, 'assets'), out, '1.2.3')
    const before = JSON.parse(readFileSync(out, 'utf8'))
    writeFileSync(mac, 'after-notarized')
    markNotarized(out, mac)
    const after = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(after.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].notarized, true)
    assert.notEqual(after.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].sha256, before.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].sha256)
    assert.deepEqual(after.assets['launcher-linux-x64/b.deb'], before.assets['launcher-linux-x64/b.deb'])
    assert.ok(after.notarizedAt)
    assert.throws(() => markNotarized(out, path.join(dir, 'nope.dmg')), /清单里没有资产/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

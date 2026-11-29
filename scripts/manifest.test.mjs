// 文件用途：钉住版本清单的生成与公证回写行为，确保覆盖资产时只改命中那一条。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generate, markNotarized } from '../scripts/manifest.mjs'

const script = fileURLToPath(new URL('./manifest.mjs', import.meta.url))
const extras = {
  notes: '本次更新：修复下载说明与若干问题',
  appName: 'DSH Launcher',
  assetBaseUrl: 'https://example.test/release',
}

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

test('生成清单可带更新说明、应用名和资产基址，公证回写原样保留', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-manifest-'))
  try {
    const assets = path.join(dir, 'assets')
    mkdirSync(path.join(assets, 'darwin-arm64'), { recursive: true })
    const mac = path.join(assets, 'darwin-arm64', 'DSH Launcher_1.0_aarch64.dmg')
    writeFileSync(mac, 'before')
    const out = path.join(dir, 'manifest.json')

    const generated = generate(assets, out, '1.2.3', extras)
    assert.equal(generated.notes, extras.notes)
    assert.equal(generated.appName, extras.appName)
    assert.equal(generated.assetBaseUrl, extras.assetBaseUrl)
    const before = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(before.notes, extras.notes)
    assert.equal(before.appName, extras.appName)
    assert.equal(before.assetBaseUrl, extras.assetBaseUrl)

    writeFileSync(mac, 'after-notarized')
    markNotarized(out, mac)
    const after = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(after.notes, extras.notes)
    assert.equal(after.appName, extras.appName)
    assert.equal(after.assetBaseUrl, extras.assetBaseUrl)
    assert.equal(after.assets['darwin-arm64/DSH Launcher_1.0_aarch64.dmg'].notarized, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('更新说明超过 8KB 或字段格式不对时拒绝生成', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-manifest-'))
  try {
    const assets = path.join(dir, 'assets')
    mkdirSync(path.join(assets, 'win32-x64'), { recursive: true })
    writeFileSync(path.join(assets, 'win32-x64', 'b.msi'), 'win')
    const out = path.join(dir, 'manifest.json')
    assert.throws(() => generate(assets, out, '1.2.3', { notes: 'x'.repeat(8 * 1024 + 1) }), /8KB/)
    assert.throws(() => generate(assets, out, '1.2.3', { appName: '   ' }), /appName/)
    assert.throws(() => generate(assets, out, '1.2.3', { assetBaseUrl: 'ftp://example.test' }), /http\(s\)/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('命令行 generate 支持 --notes 文件、--app-name、--asset-base-url', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-manifest-'))
  try {
    const assets = path.join(dir, 'assets')
    mkdirSync(path.join(assets, 'win32-x64'), { recursive: true })
    writeFileSync(path.join(assets, 'win32-x64', 'b.msi'), 'win')
    const out = path.join(dir, 'manifest.json')
    const notesFile = path.join(dir, 'notes.txt')
    writeFileSync(notesFile, '命令行写入的更新说明')
    execFileSync(process.execPath, [
      script, 'generate', assets, out, '2.0.0',
      '--notes', notesFile,
      '--app-name', 'DSH Launcher',
      '--asset-base-url', 'https://cdn.example.test/release',
    ])
    const manifest = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(manifest.version, '2.0.0')
    assert.equal(manifest.notes, '命令行写入的更新说明')
    assert.equal(manifest.appName, 'DSH Launcher')
    assert.equal(manifest.assetBaseUrl, 'https://cdn.example.test/release')
    assert.ok(manifest.assets['win32-x64/b.msi'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

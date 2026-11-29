/**
 * 文件用途：更新器纯函数与注入式流程自检。全部用假体，不建 socket、不写盘、不联网。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareVersions,
  isNewerVersion,
  validateManifest,
  selectPlatformAssets,
  selectInstallAsset,
  verifyAssetDigests,
  checkForUpdate,
  performUpdate,
  createUpdater,
} from '../src/updater.js'

const sha = (ch) => ch.repeat(64)
const target = { platform: 'linux', arch: 'x64' }

function manifest(version = '0.2.0', overrides = {}) {
  return {
    version,
    generatedAt: '2026-01-01T00:00:00.000Z',
    assets: {
      'darwin-arm64/App.dmg': { sha256: sha('1'), size: 10, notarized: false },
      'darwin-arm64/AppNotarized.dmg': { sha256: sha('2'), size: 11, notarized: true },
      'darwin-x64/App.dmg': { sha256: sha('3'), size: 12 },
      'linux-x64/app.deb': { sha256: sha('4'), size: 13 },
      'linux-x64/app.AppImage': { sha256: sha('5'), size: 14 },
      'win32-x64/app.msi': { sha256: sha('6'), size: 15 },
    },
    ...overrides,
  }
}

test('版本号逐段数值比较，缺段按 0，非法版本抛错', () => {
  assert.equal(compareVersions('0.1.0', '0.1'), 0)
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1)
  assert.equal(isNewerVersion('0.2.0', '0.1.0'), true)
  assert.equal(isNewerVersion('0.1.0', '0.1'), false)
  assert.throws(() => compareVersions('v2', '1.0.0'), /版本号无效/)
})

test('清单校验拒绝坏 sha、坏 size 和越界路径', () => {
  const good = manifest()
  assert.equal(validateManifest(good), good)
  const bad = manifest()
  bad.assets['linux-x64/app.deb'].sha256 = 'xyz'
  assert.throws(() => validateManifest(bad), /sha256/)
  const noSize = manifest()
  delete noSize.assets['linux-x64/app.deb'].size
  assert.throws(() => validateManifest(noSize), /size/)
  const escape = manifest()
  escape.assets['../outside.deb'] = { sha256: sha('7'), size: 1 }
  assert.throws(() => validateManifest(escape), /路径不合法/)
})

test('按平台架构挑资产，macOS 公证版优先，未知平台返回空', () => {
  const darwin = selectPlatformAssets(manifest(), { platform: 'darwin', arch: 'arm64' })
  assert.deepEqual(darwin.map((asset) => asset.path), [
    'darwin-arm64/AppNotarized.dmg',
    'darwin-arm64/App.dmg',
  ])
  assert.deepEqual(selectPlatformAssets(manifest(), { platform: 'linux', arch: 'ppc64' }), [])
})

test('安装资产只取一个，Linux 优先 deb', () => {
  assert.equal(selectInstallAsset(manifest(), target).path, 'linux-x64/app.deb')
  assert.equal(selectInstallAsset(manifest(), { platform: 'win32', arch: 'x64' }).path, 'win32-x64/app.msi')
  assert.equal(selectInstallAsset(manifest(), { platform: 'linux', arch: 'arm64' }), null)
})

test('逐文件校验能抓出缺失、sha 不符和大小不符', () => {
  const assets = [{ path: 'linux-x64/app.deb', sha256: sha('4'), size: 13 }]
  assert.deepEqual(verifyAssetDigests(assets, {
    'linux-x64/app.deb': { sha256: sha('4'), size: 13 },
  }), [])
  assert.deepEqual(verifyAssetDigests(assets, {}), [
    { path: 'linux-x64/app.deb', reason: 'missing' },
  ])
  assert.deepEqual(verifyAssetDigests(assets, {
    'linux-x64/app.deb': { sha256: sha('9'), size: 13 },
  }), [{ path: 'linux-x64/app.deb', reason: 'sha256-mismatch' }])
  assert.deepEqual(verifyAssetDigests(assets, {
    'linux-x64/app.deb': { sha256: sha('4'), size: 99 },
  }), [{ path: 'linux-x64/app.deb', reason: 'size-mismatch' }])
})

test('查清单只判断有没有新版，网络函数可注入', async () => {
  let calls = 0
  const load = async () => { calls += 1; return manifest() }
  const newer = await checkForUpdate({ currentVersion: '0.1.0', fetchManifest: load })
  assert.equal(newer.available, true)
  assert.equal(newer.manifest.version, '0.2.0')
  const older = await checkForUpdate({ currentVersion: '0.3.0', fetchManifest: load })
  assert.equal(older.available, false)
  assert.equal(calls, 2)
})

test('下载、校验、安装按序进行，成功时不回滚', async () => {
  const steps = []
  const result = await performUpdate({
    manifest: manifest(),
    currentVersion: '0.1.0',
    target,
    downloadDir: '/fake/updates',
    assetBaseUrl: 'https://example.test/release/',
    downloadAsset: async (url, dest) => { steps.push(`download:${url}:${dest}`); return dest },
    hashFile: async () => sha('4'),
    statFile: async () => 13,
    install: async () => { steps.push('install') },
    rollback: async () => { steps.push('rollback') },
    onProgress: (event) => { steps.push(`progress:${event.step}`) },
  })
  assert.deepEqual(result, { updated: true, version: '0.2.0' })
  assert.deepEqual(steps, [
    'progress:download',
    'download:https://example.test/release/linux-x64/app.deb:/fake/updates/app.deb',
    'progress:verify',
    'progress:install',
    'install',
    'progress:done',
  ])
})

test('sha 不符时不安装、不动现有版本', async () => {
  let installed = false
  await assert.rejects(performUpdate({
    manifest: manifest(),
    currentVersion: '0.1.0',
    target,
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, dest) => dest,
    hashFile: async () => sha('8'),
    statFile: async () => 13,
    install: async () => { installed = true },
  }), /校验失败/)
  assert.equal(installed, false)
})

test('安装阶段失败会退回旧版', async () => {
  const steps = []
  await assert.rejects(performUpdate({
    manifest: manifest(),
    currentVersion: '0.1.0',
    target,
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, dest) => dest,
    hashFile: async () => sha('4'),
    statFile: async () => 13,
    install: async () => { steps.push('install'); throw new Error('切换失败') },
    rollback: async () => { steps.push('rollback') },
  }), /切换失败/)
  assert.deepEqual(steps, ['install', 'rollback'])
})

test('签名接口留位但没验签器时拒绝安装，验签失败也不装', async () => {
  const signed = manifest('0.2.0', { signature: { algorithm: 'ed25519', value: 'AA==' } })
  const base = {
    manifest: signed,
    currentVersion: '0.1.0',
    target,
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, dest) => dest,
    hashFile: async () => sha('4'),
    statFile: async () => 13,
    install: async () => { throw new Error('不该安装') },
  }
  await assert.rejects(performUpdate(base), /未配置验签器/)
  await assert.rejects(performUpdate({ ...base, signatureVerifier: async () => false }), /验签失败/)
  const ok = await performUpdate({ ...base, signatureVerifier: async () => true, install: async () => {} })
  assert.equal(ok.updated, true)
})

test('定时检查可注入时钟，启动即查一次并定期再查', async () => {
  let tick
  let cleared
  let loads = 0
  const available = []
  const updater = createUpdater({
    currentVersion: '0.1.0',
    manifestUrl: 'https://example.test/launcher-manifest.json',
    fetchManifest: async () => { loads += 1; return manifest() },
    checkIntervalMs: 1000,
    timers: {
      setInterval(fn) { tick = fn; return 7 },
      clearInterval(id) { cleared = id },
    },
    onUpdateAvailable: (result) => available.push(result.manifest.version),
  })
  updater.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(loads, 1)
  assert.deepEqual(available, ['0.2.0'])
  await tick()
  assert.equal(loads, 2)
  updater.stop()
  assert.equal(cleared, 7)
})

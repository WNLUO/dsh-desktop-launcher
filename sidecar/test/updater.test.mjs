/**
 * 文件用途：更新器纯函数与注入式流程自检。全部用假体，不建 socket、不写盘、不联网。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  UpdateError,
  compareVersions,
  isNewerVersion,
  validateManifest,
  selectPlatformAssets,
  selectInstallAsset,
  verifyAssetDigests,
  fetchManifest,
  downloadAsset,
  checkForUpdate,
  performUpdate,
  createUpdater,
} from '../src/updater.js'

const sha = (ch) => ch.repeat(64)
const target = { platform: 'linux', arch: 'x64' }
const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** 假响应：body 是异步可迭代，和 fetch 的 ReadableStream 一样可流式读。 */
function responseOf(chunks, options = {}) {
  const { status = 200, headers = {} } = options
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body: (async function* stream() {
      for (const chunk of chunks) yield chunk
    })(),
  }
}

const stageIs = (stage, pattern) => (error) => {
  assert.ok(error instanceof UpdateError, `应为 UpdateError，实际 ${error?.name}`)
  assert.equal(error.stage, stage)
  if (pattern) assert.match(error.message, pattern)
  return true
}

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
    `download:https://example.test/release/linux-x64/app.deb:${path.join('/fake/updates', 'app.deb')}`,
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

test('清单可选字段：notes / appName / assetBaseUrl 类型与长度按中文错误拒绝', () => {
  const good = manifest('0.2.0', {
    notes: '修复若干问题',
    appName: 'DSH Launcher',
    assetBaseUrl: 'https://example.test/release',
  })
  assert.equal(validateManifest(good), good)

  const cases = [
    [{ notes: 42 }, /notes 必须是字符串/],
    [{ notes: 'x'.repeat(8 * 1024 + 1) }, /notes 超过 8KB/],
    [{ appName: '' }, /appName 必须是/],
    [{ appName: 'x'.repeat(129) }, /appName 必须是/],
    [{ assetBaseUrl: 'ftp://example.test/release' }, /assetBaseUrl 必须是 http\(s\) 地址/],
    [{ assetBaseUrl: 42 }, /assetBaseUrl 必须是 http\(s\) 地址/],
  ]
  for (const [overrides, pattern] of cases) {
    assert.throws(() => validateManifest(manifest('0.2.0', overrides)), stageIs('manifest', pattern))
  }
})

test('preferredExtension 优先选包，没命中时退回平台原有顺序', () => {
  assert.equal(selectInstallAsset(manifest(), target).path, 'linux-x64/app.deb')
  assert.equal(selectInstallAsset(manifest(), target, '.AppImage').path, 'linux-x64/app.AppImage')
  assert.equal(selectInstallAsset(manifest(), target, 'appimage').path, 'linux-x64/app.AppImage')
  assert.equal(selectInstallAsset(manifest(), target, '.rpm').path, 'linux-x64/app.deb')
  const darwin = selectPlatformAssets(manifest(), { platform: 'darwin', arch: 'arm64' }, '.dmg')
  assert.deepEqual(darwin.map((asset) => asset.path), [
    'darwin-arm64/AppNotarized.dmg',
    'darwin-arm64/App.dmg',
  ])
})

test('安装流程把 preferredExtension 交给选包，当前形态是 AppImage 就下 AppImage', async () => {
  const downloads = []
  const result = await performUpdate({
    manifest: manifest(),
    currentVersion: '0.1.0',
    target,
    preferredExtension: '.AppImage',
    downloadDir: '/fake/updates',
    downloadAsset: async (url, destination) => { downloads.push(url); return destination },
    hashFile: async () => sha('5'),
    statFile: async () => 14,
    install: async () => {},
  })
  assert.deepEqual(result, { updated: true, version: '0.2.0' })
  assert.deepEqual(downloads, ['linux-x64/app.AppImage'])
})

test('流式下载边写边算 sha256 与字节数，完成后不留 .part 临时文件', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'launcher-update-'))
  try {
    const chunks = [Buffer.from('abc'), Buffer.from('defgh')]
    const payload = Buffer.concat(chunks)
    const progress = []
    const file = path.join(dir, 'pkg.deb')
    const saved = await downloadAsset('https://example.test/pkg.deb', file, {}, {
      fetch: async () => responseOf(chunks, { headers: { 'content-length': String(payload.length) } }),
      onProgress: (bytes, total) => progress.push([bytes, total]),
    })
    assert.deepEqual(saved, { path: file, sha256: sha256Of(payload), size: payload.length })
    assert.deepEqual(progress, [[3, 8], [8, 8]])
    assert.equal(await readFile(file, 'utf8'), 'abcdefgh')
    assert.deepEqual(await readdir(dir), ['pkg.deb'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('下载算出的 sha256 直接参与校验；不符时 verify 失败且不安装', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'launcher-update-'))
  try {
    const payload = Buffer.from('payload-bytes')
    const digest = sha256Of(payload)
    const assetPath = 'linux-x64/app.deb'
    const build = (hash) => ({
      version: '0.2.0',
      assets: { [assetPath]: { sha256: hash, size: payload.length } },
    })
    let installed = false
    const streamingDownload = (url, destination) => downloadAsset(url, destination, {}, {
      fetch: async () => responseOf([payload]),
    })
    const result = await performUpdate({
      manifest: build(digest),
      currentVersion: '0.1.0',
      target,
      downloadDir: dir,
      downloadAsset: streamingDownload,
      install: async () => { installed = true },
    })
    assert.equal(result.updated, true)
    assert.equal(installed, true)

    installed = false
    await assert.rejects(performUpdate({
      manifest: build(sha('0')),
      currentVersion: '0.1.0',
      target,
      downloadDir: dir,
      downloadAsset: streamingDownload,
      install: async () => { installed = true },
    }), stageIs('verify', /sha256 不符/))
    assert.equal(installed, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('清单与资产请求都带超时，网络失败只给可读原因、不带 URL', async () => {
  const hanging = (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
    })
  })
  await assert.rejects(
    fetchManifest('https://example.test/secret/launcher-manifest.json', { timeoutMs: 5, fetch: hanging }),
    stageIs('manifest', /超时/),
  )
  await assert.rejects(
    fetchManifest('https://example.test/m.json', {
      fetch: async () => { throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' }) },
    }),
    (error) => {
      stageIs('manifest', /ENOTFOUND/)(error)
      assert.ok(!error.message.includes('example.test'))
      return true
    },
  )
  await assert.rejects(
    downloadAsset('https://example.test/pkg.deb', '/fake/updates/pkg.deb', {}, {
      timeoutMs: 5,
      fetch: hanging,
    }),
    stageIs('download', /超时/),
  )
  await assert.rejects(
    downloadAsset('https://example.test/pkg.deb', '/fake/updates/pkg.deb', {}, {
      fetch: async () => responseOf([], { status: 500 }),
    }),
    stageIs('download', /HTTP 500/),
  )
})

test('更新失败按阶段带 stage：清单、下载、验签、安装', async () => {
  const base = {
    manifest: manifest(),
    currentVersion: '0.1.0',
    target,
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, destination) => destination,
    hashFile: async () => sha('4'),
    statFile: async () => 13,
    install: async () => {},
  }
  await assert.rejects(performUpdate({ ...base, target: { platform: 'linux', arch: 'ppc64' } }), stageIs('manifest', /没有匹配/))
  await assert.rejects(performUpdate({
    ...base,
    downloadAsset: async () => { throw new Error('连接被重置') },
  }), stageIs('download', /下载更新包失败/))
  const signed = manifest('0.2.0', { signature: { algorithm: 'Ed25519', value: 'AA==' } })
  await assert.rejects(performUpdate({
    ...base,
    manifest: signed,
    signatureVerifier: async () => false,
  }), stageIs('verify', /验签失败/))
  await assert.rejects(performUpdate({
    ...base,
    manifest: signed,
  }), stageIs('verify', /未配置验签器/))
  await assert.rejects(performUpdate({
    ...base,
    install: async () => { throw new Error('切换失败') },
  }), stageIs('install', /切换失败/))
})

test('check 走注入的清单加载器时，校验失败仍是 manifest 阶段错误', async () => {
  await assert.rejects(checkForUpdate({
    currentVersion: '0.1.0',
    fetchManifest: async () => ({ version: '0.2.0', assets: { 'linux-x64/app.deb': { sha256: 'bad', size: 1 } } }),
  }), stageIs('manifest', /sha256/))
})

// 文件用途：分发平台同步脚本的纯逻辑自检：配置读取、参数解析、平台/渠道判定、上传计划。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  loadConfig,
  parseArgs,
  platformOf,
  channelOf,
  releaseUrls,
  planUploads,
} from './sync-platform.mjs'

test('平台按扩展名判定，清单文件不算安装包', () => {
  assert.equal(platformOf('DSH.Launcher_0.2.2_aarch64.dmg'), 'macos')
  assert.equal(platformOf('DSH.Launcher_0.2.2_x64.msi'), 'windows')
  assert.equal(platformOf('DSH.Launcher_0.2.2_arm64.AppImage'), 'linux')
  assert.equal(platformOf('DSH.Launcher_0.2.2_arm64.deb'), 'linux')
  assert.equal(platformOf('launcher-manifest.json'), null)
})

test('渠道按架构关键字判定', () => {
  assert.equal(channelOf('DSH.Launcher_0.2.2_aarch64.dmg'), 'stable-arm64')
  assert.equal(channelOf('DSH.Launcher_0.2.2_arm64.AppImage'), 'stable-arm64')
  assert.equal(channelOf('DSH.Launcher_0.2.2_x64.dmg'), 'stable-x64')
  assert.equal(channelOf('DSH.Launcher_0.2.2_amd64.deb'), 'stable-x64')
  assert.equal(channelOf('something-unknown.bin'), 'stable')
})

test('release 地址按 tag 拼，不用 latest 别名', () => {
  const urls = releaseUrls('0.2.2', 'DSH.Launcher_0.2.2_aarch64.dmg')
  assert.match(urls.manifest, /releases\/download\/launcher-v0\.2\.2\/launcher-manifest\.json$/)
  assert.match(urls.asset, /launcher-v0\.2\.2\/DSH\.Launcher_0\.2\.2_aarch64\.dmg$/)
})

test('配置优先读环境变量，缺项回退配置文件', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'launcher-platform-'))
  try {
    const file = path.join(dir, 'platform.env')
    await writeFile(file, 'DIST_BASE_URL=https://example.test/\nDIST_API_TOKEN=afd_file\nDIST_APP_ID_MACOS=28\n')
    const config = loadConfig(file, {})
    assert.equal(config.baseUrl, 'https://example.test')
    assert.equal(config.token, 'afd_file')
    assert.equal(config.appIds.macos, '28')
    assert.equal(config.appIds.windows, '')

    const overridden = loadConfig(file, { DIST_API_TOKEN: 'afd_env' })
    assert.equal(overridden.token, 'afd_env')

    // 环境变量为空时仍回退配置文件；只有配置文件和环境变量都缺才报错。
    assert.equal(loadConfig(file, { DIST_API_TOKEN: '' }).token, 'afd_file')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('缺配置直接报错，不静默跳过', () => {
  assert.throws(() => loadConfig('/nonexistent/platform.env', {}), /缺少分发平台配置/)
})

test('参数解析支持常用开关并拒绝未知参数', () => {
  const args = parseArgs(['--version', '0.2.2', '--dry-run', '--no-latest', '--channel', 'beta'])
  assert.equal(args.version, '0.2.2')
  assert.equal(args.dryRun, true)
  assert.equal(args.latest, false)
  assert.equal(args.channel, 'beta')
  assert.throws(() => parseArgs(['--unknown']), /不认识的参数/)
  assert.throws(() => parseArgs(['--version']), /需要一个值/)
})

test('上传计划只包含配了 App ID 的平台，缺的给明确提示', () => {
  const manifest = {
    version: '0.2.2',
    assets: {
      'darwin-arm64/DSH.Launcher_0.2.2_aarch64.dmg': { downloadName: 'DSH.Launcher_0.2.2_aarch64.dmg' },
      'darwin-x64/DSH.Launcher_0.2.2_x64.dmg': { downloadName: 'DSH.Launcher_0.2.2_x64.dmg' },
      'win32-x64/DSH.Launcher_0.2.2_x64.msi': { downloadName: 'DSH.Launcher_0.2.2_x64.msi' },
      'linux-x64/DSH.Launcher_0.2.2_x64.AppImage': { downloadName: 'DSH.Launcher_0.2.2_x64.AppImage' },
      'linux-x64/launcher-manifest.json': { downloadName: 'launcher-manifest.json' },
    },
  }
  const { uploads, warnings } = planUploads(manifest, {
    appIds: { macos: '28', windows: '29', linux: '' },
    assetsDir: '/tmp/assets',
    baseUrl: 'https://example.test',
    token: 'afd_x',
  })
  assert.deepEqual(
    uploads.map((item) => [item.platform, item.channel, item.filename]),
    [
      ['macos', 'stable-arm64', 'DSH.Launcher_0.2.2_aarch64.dmg'],
      ['macos', 'stable-x64', 'DSH.Launcher_0.2.2_x64.dmg'],
      ['windows', 'stable-x64', 'DSH.Launcher_0.2.2_x64.msi'],
    ],
  )
  assert.equal(uploads[0].file, path.join('/tmp/assets', 'DSH.Launcher_0.2.2_aarch64.dmg'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /缺少 linux 的 App ID/)
})

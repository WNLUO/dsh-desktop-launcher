// 文件用途：在本机把 GitHub release 上的启动器安装包同步到 APP 分发平台。
// 分发平台那台服务器到 GitHub 网络不通、GitHub runner 到分发平台也不通，所以固定由本机跑：
// 先从 tag 对应的 release 拉资产并按清单校验 sha256，再逐个平台 multipart 上传。
//
// 用法：node scripts/sync-platform.mjs [--version 0.2.2] [--channel stable] [--dry-run]
//       [--no-latest] [--cache <目录>] [--assets <已下载目录>] [--env <配置文件>]
// 凭据从环境变量读；没设时读 ~/.dsh/launcher/platform.env（KEY=VALUE，0600）。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'WNLUO/dsh-desktop-launcher'
const DEFAULT_ENV_FILE = path.join(homedir(), '.dsh', 'launcher', 'platform.env')

const ACCEPTED = {
  macos: ['.dmg', '.zip'],
  windows: ['.msi', '.exe', '.zip'],
  linux: ['.appimage', '.deb', '.tar.gz'],
}

class SyncError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** 环境变量优先，其次读配置文件；只认 KEY=VALUE，注释与空行跳过。 */
export function loadConfig(envFile = DEFAULT_ENV_FILE, env = process.env) {
  const fileValues = {}
  if (envFile && existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const text = line.trim()
      if (!text || text.startsWith('#')) continue
      const at = text.indexOf('=')
      if (at < 1) continue
      fileValues[text.slice(0, at).trim()] = text.slice(at + 1).trim()
    }
  }
  const pick = (name) => (env[name] && env[name].trim()) || fileValues[name] || ''
  const baseUrl = pick('DIST_BASE_URL').replace(/\/+$/, '')
  const token = pick('DIST_API_TOKEN')
  if (!baseUrl || !token) {
    throw new SyncError('config', '缺少分发平台配置：需要 DIST_BASE_URL 与 DIST_API_TOKEN（环境变量或 ~/.dsh/launcher/platform.env）')
  }
  return {
    baseUrl,
    token,
    appIds: {
      macos: pick('DIST_APP_ID_MACOS') || pick('DIST_APP_ID'),
      windows: pick('DIST_APP_ID_WINDOWS') || pick('DIST_APP_ID'),
      linux: pick('DIST_APP_ID_LINUX'),
    },
  }
}

export function parseArgs(argv) {
  const args = {
    version: '',
    channel: 'stable',
    dryRun: false,
    latest: true,
    cacheDir: path.join(homedir(), '.dsh', 'launcher', 'release-assets'),
    assetsDir: '',
    envFile: DEFAULT_ENV_FILE,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new SyncError('usage', `${flag} 需要一个值`)
      index += 1
      return next
    }
    if (flag === '--version') args.version = value()
    else if (flag === '--channel') args.channel = value()
    else if (flag === '--cache') args.cacheDir = path.resolve(value())
    else if (flag === '--assets') args.assetsDir = path.resolve(value())
    else if (flag === '--env') args.envFile = path.resolve(value())
    else if (flag === '--dry-run') args.dryRun = true
    else if (flag === '--no-latest') args.latest = false
    else throw new SyncError('usage', `不认识的参数 ${flag}`)
  }
  return args
}

/** 平台按扩展名判平台、按架构关键字判渠道；与 release 里的资产命名保持一致。 */
export function platformOf(filename) {
  const name = String(filename).toLowerCase()
  if (name.endsWith('.dmg')) return 'macos'
  if (name.endsWith('.msi') || name.endsWith('.exe')) return 'windows'
  if (name.endsWith('.appimage') || name.endsWith('.deb') || name.endsWith('.tar.gz')) return 'linux'
  return null
}

export function channelOf(filename) {
  const name = String(filename).toLowerCase()
  if (name.includes('aarch64') || name.includes('arm64')) return 'stable-arm64'
  if (name.includes('amd64') || name.includes('x64')) return 'stable-x64'
  return 'stable'
}

export function releaseUrls(version, assetName) {
  const tag = `launcher-v${version}`
  return {
    manifest: `https://github.com/${REPO}/releases/download/${tag}/launcher-manifest.json`,
    asset: `https://github.com/${REPO}/releases/download/${tag}/${encodeURIComponent(assetName)}`,
  }
}

/** 按清单把该 tag 的资产拉到本地缓存，并逐个核对 sha256 与大小；清单本身也核。 */
export async function downloadRelease(version, {
  cacheDir,
  assetsDir,
  fetchImpl = globalThis.fetch,
  log = () => {},
  // 只下拉这个平台真会上传的资产；没配 App ID 的平台不必白下几百 MB。
  wanted = () => true,
}) {
  if (assetsDir) return { dir: assetsDir, manifest: readLocalManifest(assetsDir, version) }
  mkdirSync(cacheDir, { recursive: true })
  const manifestPath = path.join(cacheDir, `launcher-manifest-${version}.json`)
  const { manifest } = releaseUrls(version)
  const response = await fetchImpl(manifest, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new SyncError('download', `拉取 ${version} 的清单失败：HTTP ${response.status}`)
  const raw = await response.text()
  writeFileSync(manifestPath, raw)
  const parsed = JSON.parse(raw)
  if (parsed.version !== version) {
    throw new SyncError('manifest', `清单版本 ${parsed.version} 与请求的 ${version} 不一致`)
  }
  for (const [key, asset] of Object.entries(parsed.assets)) {
    const name = asset.downloadName || path.basename(key)
    if (!wanted(name)) continue
    const target = path.join(cacheDir, name)
    const url = releaseUrls(version, name).asset
    log(`下载 ${name}`)
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60_000) })
    if (!res.ok) throw new SyncError('download', `下载 ${name} 失败：HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    const digest = createHash('sha256').update(buffer).digest('hex')
    if (digest !== asset.sha256) {
      throw new SyncError('verify', `${name} 的 sha256 与清单不符，拒绝上传`)
    }
    if (asset.size && buffer.length !== asset.size) {
      throw new SyncError('verify', `${name} 的大小与清单不符，拒绝上传`)
    }
    writeFileSync(target, buffer)
  }
  return { dir: cacheDir, manifest: parsed, manifestPath }
}

function readLocalManifest(dir, version) {
  const file = path.join(dir, `launcher-manifest-${version}.json`)
  if (!existsSync(file)) throw new SyncError('assets', `本地资产目录缺少 launcher-manifest-${version}.json`)
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (parsed.version !== version) throw new SyncError('manifest', `清单版本 ${parsed.version} 与请求的 ${version} 不一致`)
  return parsed
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 上传一个安装包；5xx/429 与网络异常重试 3 次，4xx 直接失败。 */
async function uploadVersion(config, { platform, file, filename, version, channel, latest, fetchImpl, log }) {
  let last = { ok: false, status: 0, body: '未发起请求' }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const form = new FormData()
      form.set('file', new Blob([readFileSync(file)]), filename)
      form.set('version_name', version)
      form.set('build_number', version)
      form.set('channel', channel)
      form.set('is_public', 'true')
      if (latest) form.set('is_latest', 'true')
      form.set('status', 'active')
      const res = await fetchImpl(`${config.baseUrl}/api/open/apps/${config.appIds[platform]}/versions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.token}` },
        body: form,
        signal: AbortSignal.timeout(10 * 60_000),
      })
      const text = await res.text()
      let payload = null
      try { payload = JSON.parse(text) } catch { /* 非 JSON 一律按失败处理 */ }
      last = { ok: res.ok && !!payload?.data, status: res.status, body: text }
      if (last.ok || (res.status < 500 && res.status !== 429)) return last
    } catch (error) {
      last = { ok: false, status: 0, body: String(error?.message ?? error) }
    }
    if (attempt < 2) {
      const wait = 1000 * 2 ** attempt
      log(`${filename} 第 ${attempt + 1} 次上传失败（HTTP ${last.status}），${wait / 1000}s 后重试`)
      await sleep(wait)
    }
  }
  return last
}

export function planUploads(manifest, { appIds, assetsDir, baseUrl, token }) {
  const missing = new Set()
  const uploads = []
  for (const [key, asset] of Object.entries(manifest.assets)) {
    const filename = asset.downloadName || path.basename(key)
    const platform = platformOf(filename)
    if (!platform) continue // launcher-manifest.json 不传：平台只收安装包
    if (!ACCEPTED[platform].some((ext) => filename.toLowerCase().endsWith(ext))) {
      missing.add(`扩展名不在允许列表：${filename}`)
      continue
    }
    if (!appIds[platform]) {
      missing.add(`缺少 ${platform} 的 App ID，跳过 ${filename}`)
      continue
    }
    uploads.push({ platform, filename, file: path.join(assetsDir, filename), channel: channelOf(filename) })
  }
  return { uploads, warnings: [...missing], config: { appIds, baseUrl, token } }
}

async function main(argv) {
  const args = parseArgs(argv)
  const version = args.version || JSON.parse(readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version
  const config = loadConfig(args.envFile)
  const log = (line) => console.log(line)

  const wanted = (name) => {
    const platform = platformOf(name)
    return !!platform && !!config.appIds[platform]
  }
  const { dir, manifest } = await downloadRelease(version, {
    cacheDir: args.cacheDir,
    assetsDir: args.assetsDir,
    log: args.assetsDir ? () => {} : log,
    wanted,
  })
  const { uploads, warnings } = planUploads(manifest, { appIds: config.appIds, assetsDir: dir, ...config })
  for (const warning of warnings) log(`跳过：${warning}`)
  if (!uploads.length) throw new SyncError('nothing', '没有可上传的安装包')

  if (args.dryRun) {
    for (const item of uploads) log(`[dry-run] ${item.filename} → ${item.platform} / ${item.channel}`)
    return
  }

  let uploaded = 0
  const failed = []
  for (const item of uploads) {
    const result = await uploadVersion(config, {
      ...item,
      version,
      latest: args.latest,
      fetchImpl: globalThis.fetch,
      log,
    })
    if (result.ok) {
      uploaded += 1
      log(`已上传 ${item.filename} → ${item.platform} / ${item.channel}`)
    } else {
      failed.push(`${item.filename}：HTTP ${result.status} ${result.body.slice(0, 200)}`)
      log(`失败 ${item.filename}：HTTP ${result.status} ${result.body.slice(0, 200)}`)
    }
  }
  if (failed.length) {
    throw new SyncError('upload', `${failed.length} 个安装包上传失败：\n${failed.join('\n')}`)
  }
  log(`同步完成：${version} 共上传 ${uploaded} 个安装包`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = error.code === 'usage' ? 2 : 1
  })
}

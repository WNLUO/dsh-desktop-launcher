/**
 * 文件用途：启动器更新器。启动时与定期查 GitHub release 上的 launcher-manifest.json，
 * 比本机版本新就回调提示；下载、逐文件 sha256 校验、Ed25519 验签、安装分步走。
 * 校验不过不安装；安装失败由调用方提供的 rollback 退回旧版，绝不先删旧包。
 * 纯函数与可注入的网络/落盘函数分开，测试用假体，不建真实 socket、不碰凭据。
 * 2026-11-29：导出版本读取与默认网络/落盘函数，供控制口注入更新流程。
 * 2026-11-29：清单加 notes / appName / assetBaseUrl；下载改流式写临时文件并边写边算 sha256，
 * 网络请求带超时，资产可按 preferredExtension 优先，所有更新错误带 stage 与可读中文。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UPDATE_PUBLIC_KEY, verifyManifestSignature } from './update-key.js'

export const MANIFEST_FILE = 'launcher-manifest.json'
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
export const MANIFEST_TIMEOUT_MS = 30 * 1000
export const ASSET_TIMEOUT_MS = 15 * 60 * 1000
export const MAX_NOTES_BYTES = 8 * 1024
export const MAX_APP_NAME_LENGTH = 128
export const UPDATE_STAGES = Object.freeze(['manifest', 'download', 'verify', 'install'])

const SHA256 = /^[0-9a-f]{64}$/i
const VERSION = /^\d+(?:\.\d+)*$/
const PREFIX = new Map([
  ['darwin:arm64', 'darwin-arm64'],
  ['darwin:x64', 'darwin-x64'],
  ['linux:arm64', 'linux-arm64'],
  ['linux:x64', 'linux-x64'],
  ['win32:x64', 'win32-x64'],
])
const EXTENSIONS = {
  darwin: ['.dmg'],
  linux: ['.deb', '.AppImage', '.rpm'],
  win32: ['.msi', '.exe'],
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 更新链路统一错误：stage 说明卡在清单 / 下载 / 校验 / 安装哪一步，message 可直接给用户看。 */
export class UpdateError extends Error {
  constructor(stage, message, cause) {
    super(message)
    this.name = 'UpdateError'
    this.stage = stage
    if (cause !== undefined) this.cause = cause
  }
}

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/** 版本号按点分段逐段数值比较；缺段按 0 处理。非法版本直接抛错，不静默当作旧版。 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function parseVersion(value) {
  if (typeof value !== 'string' || !VERSION.test(value)) {
    throw new Error(`版本号无效：${String(value)}`)
  }
  return value.split('.').map(Number)
}

export function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0
}

/**
 * 清单结构与每个资产条目都要过这一关；这是下载前的第一道闸。
 * 资产路径只允许清单内的相对路径，避免网络来的清单把下载写到别处。
 * notes / appName / assetBaseUrl 都是可选字段，出现时校验类型与长度。
 */
export function validateManifest(manifest) {
  if (!isObject(manifest)) throw new UpdateError('manifest', '版本清单必须是对象')
  if (typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) {
    throw new UpdateError('manifest', `清单版本号无效：${String(manifest.version)}`)
  }
  if (!isObject(manifest.assets) || Object.keys(manifest.assets).length === 0) {
    throw new UpdateError('manifest', '清单没有任何资产')
  }
  for (const [rel, entry] of Object.entries(manifest.assets)) {
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').includes('..')) {
      throw new UpdateError('manifest', `资产路径不合法：${rel}`)
    }
    if (!isObject(entry) || typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
      throw new UpdateError('manifest', `资产缺少合法 sha256：${rel}`)
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new UpdateError('manifest', `资产 size 无效：${rel}`)
    }
    if (entry.notarized !== undefined && typeof entry.notarized !== 'boolean') {
      throw new UpdateError('manifest', `资产 notarized 无效：${rel}`)
    }
  }
  if (manifest.notes !== undefined) {
    if (typeof manifest.notes !== 'string') {
      throw new UpdateError('manifest', '清单 notes 必须是字符串')
    }
    if (Buffer.byteLength(manifest.notes, 'utf8') > MAX_NOTES_BYTES) {
      throw new UpdateError('manifest', '清单 notes 超过 8KB 上限')
    }
  }
  if (manifest.appName !== undefined) {
    if (typeof manifest.appName !== 'string'
      || manifest.appName.trim().length === 0
      || manifest.appName.length > MAX_APP_NAME_LENGTH) {
      throw new UpdateError('manifest', `清单 appName 必须是 1-${MAX_APP_NAME_LENGTH} 字符的非空字符串`)
    }
  }
  if (manifest.assetBaseUrl !== undefined) {
    if (typeof manifest.assetBaseUrl !== 'string' || !isHttpUrl(manifest.assetBaseUrl)) {
      throw new UpdateError('manifest', '清单 assetBaseUrl 必须是 http(s) 地址')
    }
  }
  // 未来加签名时：清单带 signature 但没有验签器，performUpdate 会直接拒绝安装。
  if (manifest.signature !== undefined && (!isObject(manifest.signature) || typeof manifest.signature.algorithm !== 'string' || typeof manifest.signature.value !== 'string')) {
    throw new UpdateError('manifest', '清单签名格式无效')
  }
  return manifest
}

function normalizeExtension(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toLowerCase()
  if (!/^\.[a-z0-9.]+$/.test(text.startsWith('.') ? text : `.${text}`)) return ''
  return text.startsWith('.') ? text : `.${text}`
}

/**
 * 按构建产物的平台前缀挑资产，macOS 已公证的排在前面。
 * 传 preferredExtension（如当前形态是 AppImage）时，该扩展名排在最前；没有命中就退回原顺序。
 */
export function selectPlatformAssets(
  manifest,
  target = { platform: process.platform, arch: process.arch },
  preferredExtension = '',
) {
  const prefix = PREFIX.get(`${target.platform}:${target.arch}`)
  if (!prefix) return []
  const extensions = EXTENSIONS[target.platform] ?? []
  const preferred = normalizeExtension(preferredExtension)
  return Object.entries(manifest.assets)
    .filter(([rel]) => rel === prefix || rel.startsWith(`${prefix}/`) || rel.startsWith(`${prefix}-`))
    .map(([rel, entry]) => ({ path: rel, ...entry }))
    .sort((a, b) => {
      const pa = preferred && a.path.toLowerCase().endsWith(preferred) ? 0 : 1
      const pb = preferred && b.path.toLowerCase().endsWith(preferred) ? 0 : 1
      if (pa !== pb) return pa - pb
      const na = a.notarized === true ? 0 : 1
      const nb = b.notarized === true ? 0 : 1
      if (na !== nb) return na - nb
      const ea = extensions.findIndex((ext) => a.path.toLowerCase().endsWith(ext.toLowerCase()))
      const eb = extensions.findIndex((ext) => b.path.toLowerCase().endsWith(ext.toLowerCase()))
      return (ea < 0 ? extensions.length : ea) - (eb < 0 ? extensions.length : eb)
    })
}

/** 一次更新只装一个平台包，取排序后的第一个。 */
export function selectInstallAsset(manifest, target, preferredExtension = '') {
  return selectPlatformAssets(manifest, target, preferredExtension)[0] ?? null
}

/** digests 为 { 资产相对路径: { sha256, size } }；返回问题列表，空数组表示通过。 */
export function verifyAssetDigests(assets, digests) {
  const problems = []
  for (const asset of assets) {
    const digest = digests[asset.path]
    if (!digest) {
      problems.push({ path: asset.path, reason: 'missing' })
      continue
    }
    if (typeof digest.sha256 !== 'string' || digest.sha256.toLowerCase() !== asset.sha256.toLowerCase()) {
      problems.push({ path: asset.path, reason: 'sha256-mismatch' })
    }
    if (typeof digest.size === 'number' && digest.size !== asset.size) {
      problems.push({ path: asset.path, reason: 'size-mismatch' })
    }
  }
  return problems
}

const PROBLEM_REASONS = {
  missing: '缺少校验信息',
  'sha256-mismatch': 'sha256 不符',
  'size-mismatch': '大小不符',
}

export function localVersion() {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'version.json')
  return JSON.parse(readFileSync(file, 'utf8')).version
}

/** 网络失败只报可读原因，不把请求地址带进错误，避免清单地址随错误回传。 */
function networkFailure(stage, error, label) {
  const code = typeof error?.code === 'string' ? error.code : ''
  return new UpdateError(stage, code ? `${label}（${code}）` : label, error)
}

function timeoutLabel(timeoutMs) {
  return timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} 秒` : `${timeoutMs} 毫秒`
}

async function request(url, { fetchImpl, timeoutMs, stage, timeoutMessage }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted) throw new UpdateError(stage, timeoutMessage, error)
    throw networkFailure(stage, error, stage === 'manifest' ? '拉取版本清单失败' : '下载更新包失败')
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchManifest(manifestUrl, options = {}) {
  const {
    timeoutMs = MANIFEST_TIMEOUT_MS,
    fetch: fetchImpl = globalThis.fetch,
    attempts = 3,
    retryDelayMs = 800,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = options
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await request(manifestUrl, {
        fetchImpl,
        timeoutMs,
        stage: 'manifest',
        timeoutMessage: `拉取版本清单超时（${timeoutLabel(timeoutMs)}）`,
      })
      // 4xx 是地址或权限问题，重试没有意义；5xx/429 与网络异常才退避重试。
      if (!response.ok) {
        const error = new UpdateError('manifest', `拉取版本清单失败：HTTP ${response.status}`)
        if (response.status < 500 && response.status !== 429) throw error
        lastError = error
      } else {
        try {
          return await response.json()
        } catch {
          throw new UpdateError('manifest', '版本清单不是合法 JSON')
        }
      }
    } catch (error) {
      lastError = error instanceof UpdateError ? error : new UpdateError('manifest', `拉取版本清单失败：${error.message}`)
    }
    if (attempt < attempts) await sleep(retryDelayMs * attempt)
  }
  throw lastError ?? new UpdateError('manifest', '拉取版本清单失败')
}

/**
 * 流式下载：边读边写临时文件，同时累计 sha256 与字节数；完成后改名到目标路径。
 * onProgress(bytes, total) 的 total 取 content-length，缺这个头时为 0。
 */
export async function downloadAsset(url, destination, asset, options = {}) {
  const {
    onProgress = () => {},
    timeoutMs = ASSET_TIMEOUT_MS,
    fetch: fetchImpl = globalThis.fetch,
  } = options
  const response = await request(url, {
    fetchImpl,
    timeoutMs,
    stage: 'download',
    timeoutMessage: `下载更新包超时（${timeoutLabel(timeoutMs)}）`,
  })
  if (!response.ok) throw new UpdateError('download', `下载更新包失败：HTTP ${response.status}`)
  if (!response.body) throw new UpdateError('download', '下载更新包失败：响应没有正文')

  const temp = `${destination}.part`
  const hash = createHash('sha256')
  const header = Number(response.headers?.get?.('content-length'))
  const total = Number.isSafeInteger(header) && header > 0 ? header : 0
  let size = 0
  let handle = null
  try {
    await mkdir(path.dirname(destination), { recursive: true })
    handle = await open(temp, 'w')
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk)
      size += buffer.length
      hash.update(buffer)
      await handle.write(buffer)
      onProgress(size, total)
    }
    await handle.close()
    handle = null
    await rename(temp, destination)
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    if (error instanceof UpdateError) throw error
    throw new UpdateError('download', '写入更新包失败', error)
  }
  return { path: destination, sha256: hash.digest('hex'), size }
}

async function hashFile(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

async function sizeOf(file) {
  return (await stat(file)).size
}

function assetUrl(asset, baseUrl) {
  if (!baseUrl) return asset.path
  return `${baseUrl.replace(/\/$/, '')}/${asset.path.split('/').map(encodeURIComponent).join('/')}`
}

/** 查一次清单，只判定有没有更新的版本，不下载、不落盘。 */
export async function checkForUpdate(options = {}) {
  const {
    manifestUrl = MANIFEST_FILE,
    currentVersion = localVersion(),
    fetchManifest: load = fetchManifest,
    fetch: fetchImpl,
    manifestTimeoutMs = MANIFEST_TIMEOUT_MS,
  } = options
  // 加载器可注入，它抛的错误原样上抛；默认 fetchManifest 已经带 manifest 阶段。
  const raw = await load(manifestUrl, { timeoutMs: manifestTimeoutMs, fetch: fetchImpl })
  const manifest = validateManifest(raw)
  return { available: isNewerVersion(manifest.version, currentVersion), manifest }
}

/**
 * 下载 → 逐文件 sha256/大小核对 → 可选签名验签 → 安装。
 * install 由调用方负责原子替换；它抛错时调用 rollback 退回旧版。任何失败都不提前删旧包。
 */
export async function performUpdate(options = {}) {
  const {
    manifest: rawManifest,
    currentVersion = localVersion(),
    target,
    assetBaseUrl = '',
    downloadDir,
    preferredExtension = '',
    downloadAsset: save = downloadAsset,
    hashFile: hash = hashFile,
    statFile: size = sizeOf,
    signatureVerifier = null,
    install,
    rollback = null,
    onProgress = () => {},
    fetch: fetchImpl,
    assetTimeoutMs = ASSET_TIMEOUT_MS,
  } = options
  const manifest = validateManifest(rawManifest)
  if (!isNewerVersion(manifest.version, currentVersion)) {
    return { updated: false, version: manifest.version, reason: 'up-to-date' }
  }
  const asset = selectInstallAsset(manifest, target, preferredExtension)
  if (!asset) throw new UpdateError('manifest', `没有匹配 ${target?.platform}:${target?.arch} 的更新包`)
  if (!downloadDir) throw new UpdateError('download', '未配置更新包下载目录')

  const destination = path.join(downloadDir, path.basename(asset.path))
  onProgress({ step: 'download', version: manifest.version })
  let saved
  try {
    saved = await save(assetUrl(asset, assetBaseUrl), destination, asset, {
      fetch: fetchImpl,
      timeoutMs: assetTimeoutMs,
      onProgress: (bytes, total) => onProgress({
        step: 'download', version: manifest.version, bytes, total,
      }),
    })
  } catch (error) {
    if (error instanceof UpdateError) throw error
    throw new UpdateError('download', '下载更新包失败', error)
  }
  const file = typeof saved === 'string' ? saved : saved?.path ?? destination

  onProgress({ step: 'verify', version: manifest.version })
  let digest
  try {
    digest = isObject(saved) && typeof saved.sha256 === 'string' && Number.isSafeInteger(saved.size)
      ? { sha256: saved.sha256, size: saved.size }
      : { sha256: await hash(file), size: await size(file) }
  } catch (error) {
    throw new UpdateError('verify', '读取更新包校验信息失败', error)
  }
  const problems = verifyAssetDigests([asset], { [asset.path]: digest })
  if (problems.length > 0) {
    const reasons = problems.map((item) => PROBLEM_REASONS[item.reason] ?? item.reason).join('、')
    throw new UpdateError('verify', `更新包校验失败：${reasons}`)
  }
  if (manifest.signature) {
    if (!signatureVerifier) throw new UpdateError('verify', '清单带签名但未配置验签器，拒绝安装')
    let verified
    try {
      verified = await signatureVerifier({ manifest, asset, file })
    } catch (error) {
      throw new UpdateError('verify', '更新包签名验签失败', error)
    }
    if (verified !== true) throw new UpdateError('verify', '更新包签名验签失败')
  }

  if (typeof install !== 'function') throw new UpdateError('install', '未配置安装器，拒绝安装')
  onProgress({ step: 'install', version: manifest.version })
  try {
    await install({ manifest, asset, file })
  } catch (error) {
    if (typeof rollback === 'function') await rollback()
    if (error instanceof UpdateError) throw error
    const reason = typeof error?.message === 'string' && error.message ? `：${error.message}` : ''
    throw new UpdateError('install', `安装更新失败${reason}`, error)
  }
  onProgress({ step: 'done', version: manifest.version })
  return { updated: true, version: manifest.version }
}

/**
 * 默认验签器：先验清单签名，再核对下载文件本身的 sha256。
 * 验不过返回 false，由 performUpdate 抛统一错误；不读凭据、不写日志。
 */
export function createEd25519Verifier(publicKey = UPDATE_PUBLIC_KEY) {
  return async ({ manifest, asset, file }) => {
    if (!verifyManifestSignature(manifest, publicKey)) return false
    try {
      const actual = createHash('sha256').update(await readFile(file)).digest('hex')
      return actual.toLowerCase() === String(asset?.sha256 ?? '').toLowerCase()
    } catch {
      return false
    }
  }
}

/**
 * 组装定时检查：start 立刻查一次，之后按 interval 轮询；更新动作单独由调用方触发。
 * timers 可注入假体，测试不用真的等几小时。
 */
export function createUpdater(options = {}) {
  const {
    checkIntervalMs = CHECK_INTERVAL_MS,
    timers = globalThis,
    onUpdateAvailable = () => {},
    onError = () => {},
    signatureVerifier = createEd25519Verifier(),
    ...deps
  } = options
  let timer = null

  async function check() {
    try {
      const result = await checkForUpdate(deps)
      if (result.available) onUpdateAvailable(result)
      return result
    } catch (error) {
      onError(error)
      return null
    }
  }

  return {
    check,
    update: (manifest) => performUpdate({ ...deps, signatureVerifier, manifest }),
    start() {
      if (timer === null) {
        check()
        timer = timers.setInterval(check, checkIntervalMs)
      }
    },
    stop() {
      if (timer !== null) timers.clearInterval(timer)
      timer = null
    },
  }
}

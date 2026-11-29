/**
 * 文件用途：启动器更新器。启动时与定期查 GitHub release 上的 launcher-manifest.json，
 * 比本机版本新就回调提示；下载、逐文件 sha256 校验、Ed25519 验签、安装分步走。
 * 校验不过不安装；安装失败由调用方提供的 rollback 退回旧版，绝不先删旧包。
 * 纯函数与可注入的网络/落盘函数分开，测试用假体，不建真实 socket、不碰凭据。
 * 2026-11-29：导出版本读取与默认网络/落盘函数，供控制口注入更新流程。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UPDATE_PUBLIC_KEY, verifyManifestSignature } from './update-key.js'

export const MANIFEST_FILE = 'launcher-manifest.json'
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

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
 */
export function validateManifest(manifest) {
  if (!isObject(manifest)) throw new Error('版本清单必须是对象')
  if (typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) {
    throw new Error(`清单版本号无效：${String(manifest.version)}`)
  }
  if (!isObject(manifest.assets) || Object.keys(manifest.assets).length === 0) {
    throw new Error('清单没有任何资产')
  }
  for (const [rel, entry] of Object.entries(manifest.assets)) {
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').includes('..')) {
      throw new Error(`资产路径不合法：${rel}`)
    }
    if (!isObject(entry) || typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
      throw new Error(`资产缺少合法 sha256：${rel}`)
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`资产 size 无效：${rel}`)
    }
    if (entry.notarized !== undefined && typeof entry.notarized !== 'boolean') {
      throw new Error(`资产 notarized 无效：${rel}`)
    }
  }
  // 未来加签名时：清单带 signature 但没有验签器，performUpdate 会直接拒绝安装。
  if (manifest.signature !== undefined && (!isObject(manifest.signature) || typeof manifest.signature.algorithm !== 'string' || typeof manifest.signature.value !== 'string')) {
    throw new Error('清单签名格式无效')
  }
  return manifest
}

/** 按构建产物的平台前缀挑资产，macOS 已公证的排在前面。 */
export function selectPlatformAssets(manifest, target = { platform: process.platform, arch: process.arch }) {
  const prefix = PREFIX.get(`${target.platform}:${target.arch}`)
  if (!prefix) return []
  const extensions = EXTENSIONS[target.platform] ?? []
  return Object.entries(manifest.assets)
    .filter(([rel]) => rel === prefix || rel.startsWith(`${prefix}/`) || rel.startsWith(`${prefix}-`))
    .map(([rel, entry]) => ({ path: rel, ...entry }))
    .sort((a, b) => {
      const na = a.notarized === true ? 0 : 1
      const nb = b.notarized === true ? 0 : 1
      if (na !== nb) return na - nb
      const ea = extensions.findIndex((ext) => a.path.toLowerCase().endsWith(ext.toLowerCase()))
      const eb = extensions.findIndex((ext) => b.path.toLowerCase().endsWith(ext.toLowerCase()))
      return (ea < 0 ? extensions.length : ea) - (eb < 0 ? extensions.length : eb)
    })
}

/** 一次更新只装一个平台包，取排序后的第一个。 */
export function selectInstallAsset(manifest, target) {
  return selectPlatformAssets(manifest, target)[0] ?? null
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

export function localVersion() {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'version.json')
  return JSON.parse(readFileSync(file, 'utf8')).version
}

export async function fetchManifest(manifestUrl) {
  const response = await globalThis.fetch(manifestUrl)
  if (!response.ok) throw new Error(`拉版本清单失败：HTTP ${response.status}`)
  return response.json()
}

export async function downloadAsset(url, destination) {
  const response = await globalThis.fetch(url)
  if (!response.ok) throw new Error(`下载更新包失败：HTTP ${response.status}`)
  await mkdir(path.dirname(destination), { recursive: true })
  await writeFile(destination, Buffer.from(await response.arrayBuffer()))
  return destination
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
  } = options
  const manifest = validateManifest(await load(manifestUrl))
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
    downloadAsset: save = downloadAsset,
    hashFile: hash = hashFile,
    statFile: size = sizeOf,
    signatureVerifier = null,
    install,
    rollback = null,
    onProgress = () => {},
  } = options
  const manifest = validateManifest(rawManifest)
  if (!isNewerVersion(manifest.version, currentVersion)) {
    return { updated: false, version: manifest.version, reason: 'up-to-date' }
  }
  const asset = selectInstallAsset(manifest, target)
  if (!asset) throw new Error(`没有匹配 ${target?.platform}:${target?.arch} 的更新包`)
  if (!downloadDir) throw new Error('未配置更新包下载目录')
  if (manifest.signature && !signatureVerifier) {
    throw new Error('清单带签名但未配置验签器，拒绝安装')
  }

  const destination = path.join(downloadDir, path.basename(asset.path))
  onProgress({ step: 'download', version: manifest.version })
  const file = await save(assetUrl(asset, assetBaseUrl), destination, asset)
  onProgress({ step: 'verify', version: manifest.version })
  const problems = verifyAssetDigests([asset], {
    [asset.path]: { sha256: await hash(file), size: await size(file) },
  })
  if (problems.length > 0) {
    throw new Error(`更新包校验失败：${problems.map((item) => item.reason).join(',')}`)
  }
  if (manifest.signature) {
    const verified = await signatureVerifier({ manifest, asset, file })
    if (verified !== true) throw new Error('更新包签名验签失败')
  }

  if (typeof install !== 'function') throw new Error('未配置安装器，拒绝安装')
  onProgress({ step: 'install', version: manifest.version })
  try {
    await install({ manifest, asset, file })
  } catch (error) {
    if (typeof rollback === 'function') await rollback()
    throw error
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

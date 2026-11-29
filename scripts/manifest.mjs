// 文件用途：生成启动器版本清单，并在公证完成后就地更新对应资产的 sha256 与 notarized 标记。
// 版本清单是更新器和分发平台的共同真源：同一个版本号下，未公证版先发，公证版后台覆盖同一条资产。
// 清单可带更新说明、macOS bundle 名与资产下载基址；这些字段整体参与签名，公证回写时原样保留。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_NOTES_BYTES = 8 * 1024
const MAX_APP_NAME_LENGTH = 128
const HTTP_URL = /^https?:\/\//i

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

function walk(dir, base = dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full, base))
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

/** 可选字段只在给出时写进清单；类型与长度和更新器校验保持同一口径。 */
function optionalFields(extras = {}) {
  const fields = {}
  if (extras.appName !== undefined) {
    if (typeof extras.appName !== 'string'
      || extras.appName.trim().length === 0
      || extras.appName.length > MAX_APP_NAME_LENGTH) {
      throw new Error(`appName 必须是 1-${MAX_APP_NAME_LENGTH} 字符的非空文本`)
    }
    fields.appName = extras.appName
  }
  if (extras.notes !== undefined) {
    if (typeof extras.notes !== 'string') throw new Error('更新说明必须是文本')
    if (Buffer.byteLength(extras.notes, 'utf8') > MAX_NOTES_BYTES) {
      throw new Error('更新说明超过 8KB 上限')
    }
    fields.notes = extras.notes
  }
  if (extras.assetBaseUrl !== undefined) {
    if (typeof extras.assetBaseUrl !== 'string' || !HTTP_URL.test(extras.assetBaseUrl)) {
      throw new Error('assetBaseUrl 必须是 http(s) 地址')
    }
    fields.assetBaseUrl = extras.assetBaseUrl
  }
  return fields
}

/** 从 release-assets 目录生成清单；darwin 资产先标 notarized=false，公证工作流随后改写。 */
function generate(from, out, version, extras = {}) {
  const fields = optionalFields(extras)
  const assets = {}
  for (const rel of walk(from)) {
    const platform = rel.split('/')[0]
    const file = path.join(from, rel)
    // GitHub release 把资产名压平：清单键保留平台前缀与原始空格，下载名按 release 上的实际文件名写。
    assets[rel] = {
      sha256: sha256(file),
      size: statSync(file).size,
      downloadName: path.basename(rel).replace(/ /g, '.'),
      notarized: platform.includes('darwin') ? false : undefined,
    }
    if (assets[rel].notarized === undefined) delete assets[rel].notarized
  }
  const manifest = { version, generatedAt: new Date().toISOString(), ...fields, assets }
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

/** 公证通过后调用：文件名匹配到资产后改 sha256 并标 notarized=true，其余资产不动。 */
function markNotarized(manifestPath, filename) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  let hit = null
  for (const [key, value] of Object.entries(manifest.assets)) {
    if (path.basename(key) === path.basename(filename)) { hit = [key, value]; break }
  }
  if (!hit) throw new Error(`清单里没有资产 ${filename}`)
  hit[1].sha256 = sha256(filename)
  hit[1].size = statSync(filename).size
  hit[1].notarized = true
  manifest.notarizedAt = new Date().toISOString()
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  return hit[0]
}

/** 位置参数之外只认这几个开关；--notes 收的是文件路径，正文从文件读。 */
const FLAGS = {
  '--notes': 'notes',
  '--app-name': 'appName',
  '--asset-base-url': 'assetBaseUrl',
}

function parseArgs(args) {
  const positional = []
  const flags = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const key = FLAGS[arg]
    if (!key) throw new Error(`未知参数：${arg}`)
    const value = args[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少取值`)
    flags[key] = value
    i += 1
  }
  return { positional, flags }
}

function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'generate') {
    const { positional, flags } = parseArgs(args)
    const from = path.resolve(ROOT, positional[0] || 'release-assets')
    const out = path.resolve(ROOT, positional[1] || 'launcher-manifest.json')
    const version = positional[2] || JSON.parse(readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version
    const extras = { ...flags }
    if (flags.notes !== undefined) extras.notes = readFileSync(path.resolve(ROOT, flags.notes), 'utf8')
    const manifest = generate(from, out, version, extras)
    console.log(`版本清单：${Object.keys(manifest.assets).length} 个资产 → ${out}`)
    return
  }
  if (command === 'mark-notarized') {
    const manifest = path.resolve(ROOT, args[0] || 'launcher-manifest.json')
    const file = path.resolve(ROOT, args[1])
    if (!args[1]) throw new Error('用法：node scripts/manifest.mjs mark-notarized <清单> <公证后的DMG>')
    console.log(`已标公证：${markNotarized(manifest, file)}`)
    return
  }
  throw new Error('用法：node scripts/manifest.mjs generate [目录] [清单] [版本] [--notes <文件>] [--app-name <名称>] [--asset-base-url <地址>] | mark-notarized <清单> <公证后的DMG>')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

export { generate, markNotarized }

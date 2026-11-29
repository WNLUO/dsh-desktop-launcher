// 文件用途：生成启动器版本清单，并在公证完成后就地更新对应资产的 sha256 与 notarized 标记。
// 版本清单是更新器和分发平台的共同真源：同一个版本号下，未公证版先发，公证版后台覆盖同一条资产。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

/** 从 release-assets 目录生成清单；darwin 资产先标 notarized=false，公证工作流随后改写。 */
function generate(from, out, version) {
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
  const manifest = { version, generatedAt: new Date().toISOString(), assets }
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

function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'generate') {
    const from = path.resolve(ROOT, args[0] || 'release-assets')
    const out = path.resolve(ROOT, args[1] || 'launcher-manifest.json')
    const version = args[2] || JSON.parse(readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version
    const manifest = generate(from, out, version)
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
  throw new Error('用法：node scripts/manifest.mjs generate|mark-notarized ...')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

export { generate, markNotarized }

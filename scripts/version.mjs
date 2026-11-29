/**
 * 文件用途：版本坐标唯一真源 version.json 的同步与校验。
 *
 * 用法：node scripts/version.mjs --sync  把真源写进 tauri.conf.json 与 Cargo.toml；
 *      node scripts/version.mjs --check 只校验三者一致，CI 和本地自检跑这个。
 *
 * Tauri 要求版本号同时出现在配置文件和 Cargo.toml 里，没法只留一份；这里让 version.json
 * 成为唯一可编辑的真源，另两处只是生成出来的副本，避免改版本时漏掉一处。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const versionPath = join(root, 'version.json')
const tauriPath = join(root, 'src-tauri', 'tauri.conf.json')
const cargoPath = join(root, 'src-tauri', 'Cargo.toml')

const read = (path) => readFileSync(path, 'utf8')
const write = (path, text) => writeFileSync(path, text, 'utf8')

function cargoVersion(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trim() === '[package]')
  if (start < 0) return null
  for (const line of lines.slice(start + 1)) {
    if (line.trimStart().startsWith('[')) break
    const match = line.match(/^\s*version\s*=\s*"([^"]+)"\s*$/)
    if (match) return match[1]
  }
  return null
}

function syncCargoVersion(text, version) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trim() === '[package]')
  if (start < 0) throw new Error('Cargo.toml 里找不到 [package]')
  let done = false
  const out = lines.map((line, index) => {
    if (done || index <= start) return line
    if (line.trimStart().startsWith('[')) return line
    const match = line.match(/^(\s*version\s*=\s*")([^"]+)("\s*)$/)
    if (!match) return line
    done = true
    return match[1] + version + match[3]
  })
  if (!done) throw new Error('Cargo.toml 的 [package] 里找不到 version')
  return out.join('\n')
}

const { version } = JSON.parse(read(versionPath))
if (typeof version !== 'string' || !version) throw new Error('version.json 的 version 无效')

const mode = process.argv[2]
if (mode === '--sync') {
  const tauri = JSON.parse(read(tauriPath))
  tauri.version = version
  write(tauriPath, JSON.stringify(tauri, null, 2) + '\n')
  write(cargoPath, syncCargoVersion(read(cargoPath), version))
  console.log(`已把 ${version} 同步到 tauri.conf.json 与 Cargo.toml`)
} else if (mode === '--check') {
  const mirrors = [
    ['tauri.conf.json', JSON.parse(read(tauriPath)).version],
    ['Cargo.toml', cargoVersion(read(cargoPath))],
  ]
  const bad = mirrors.filter(([, value]) => value !== version)
  if (bad.length) {
    for (const [name, value] of bad) {
      console.error(`${name} 的版本是 ${value ?? '缺失'}，与 version.json 的 ${version} 不一致`)
    }
    process.exit(1)
  }
  console.log(`版本坐标一致：${version}`)
} else {
  console.error('用法：node scripts/version.mjs --check | --sync')
  process.exit(2)
}

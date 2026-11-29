// 文件用途：把官方 Node 运行时按平台解压到随包资源目录，供启动器在没有系统 node 的机器上起侧车。
// 下载 v26.8.1 压缩包与同目录 SHASUMS256.txt，按文件名核对 sha256 后用系统 tar 解出单个二进制；
// 下载函数可注入，纯函数导出供单测，脚本不依赖第三方包，也不写死绝对路径。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const NODE_VERSION = '26.8.1'
const DIST_URL = `https://nodejs.org/dist/v${NODE_VERSION}/`

// 每个目标只列压缩包、包内目录与二进制路径、落到资源目录的相对位置和是否需要可执行位。
// 落盘位置与 lib.rs 的 node_command 候选一一对应；包内目录名不能从 target 推（win32 -> win）。
const TARGETS = {
  'darwin-arm64': {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    folder: `node-v${NODE_VERSION}-darwin-arm64`,
    binary: 'bin/node',
    output: 'bin/node',
    unix: true,
  },
  'darwin-x64': {
    archive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    folder: `node-v${NODE_VERSION}-darwin-x64`,
    binary: 'bin/node',
    output: 'bin/node',
    unix: true,
  },
  'linux-arm64': {
    archive: `node-v${NODE_VERSION}-linux-arm64.tar.xz`,
    folder: `node-v${NODE_VERSION}-linux-arm64`,
    binary: 'bin/node',
    output: 'bin/node',
    unix: true,
  },
  'linux-x64': {
    archive: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
    folder: `node-v${NODE_VERSION}-linux-x64`,
    binary: 'bin/node',
    output: 'bin/node',
    unix: true,
  },
  'win32-x64': {
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    folder: `node-v${NODE_VERSION}-win-x64`,
    binary: 'node.exe',
    output: 'node.exe',
    unix: false,
  },
}

/**
 * 返回解压命令与参数。Windows 的 tar 不认 zip，必须用 PowerShell；其余平台用系统 tar。
 * tar 在 Windows 上会把绝对路径里的 C: 当远程主机，所以用相对工作目录的参数；
 * PowerShell 的当前目录不跟子进程 cwd，反而必须传绝对路径。
 */
export function extractCommand(spec, work = '') {
  if (spec.target === 'win32-x64') {
    return {
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${path.join(work, spec.archive)}' -DestinationPath '${path.join(work, 'unpacked')}' -Force`],
      useCwd: false,
    }
  }
  return { command: 'tar', args: ['-xf', spec.archive, '-C', 'unpacked'], useCwd: true }
}

/** 按目标取压缩包和落盘规格；未知目标直接报错，避免悄悄打进错误架构。 */
export function specForTarget(target) {
  const spec = TARGETS[target]
  if (!spec) {
    throw new Error(`不支持的平台 ${target}；可选：${Object.keys(TARGETS).join(', ')}`)
  }
  return { target, ...spec }
}

/** 官方发布目录下的压缩包地址。 */
export function archiveUrl(filename) {
  return `${DIST_URL}${filename}`
}

/** 官方发布目录下的校验和清单地址。 */
export function shasumsUrl() {
  return archiveUrl('SHASUMS256.txt')
}

/** 把 SHASUMS256.txt 解析成「文件名 → 小写 sha256」，忽略注释与空行。 */
export function parseShasums(text) {
  const out = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line)
    if (m) out.set(m[2], m[1].toLowerCase())
  }
  return out
}

/** 按文件名从清单里取期望 sha256；缺行就报错，不用空值蒙混过关。 */
export function expectedSha256(text, filename) {
  const hash = parseShasums(text).get(filename)
  if (!hash) throw new Error(`SHASUMS256.txt 里没有 ${filename}`)
  return hash
}

/** 计算内容的 sha256，接受 Buffer 或字符串。 */
export function sha256Of(data) {
  return createHash('sha256').update(Buffer.isBuffer(data) ? data : Buffer.from(data)).digest('hex')
}

async function defaultDownload(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`下载失败 ${url}：HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 下载、校验、解压并落盘一个平台的 Node 运行时。
 * outDir 相对仓根解析，默认 src-tauri/node-runtime；download 可注入以做离线测试。
 */
export async function bundleNode(target, outDir, download = defaultDownload) {
  const spec = specForTarget(target)
  const destRoot = path.resolve(ROOT, outDir || 'src-tauri/node-runtime')
  const [archive, sums] = await Promise.all([
    download(archiveUrl(spec.archive)),
    download(shasumsUrl()),
  ])

  const expected = expectedSha256(Buffer.from(sums).toString('utf8'), spec.archive)
  const actual = sha256Of(archive)
  if (actual !== expected) {
    throw new Error(`${spec.archive} 的 sha256 不匹配：期望 ${expected}，实际 ${actual}`)
  }

  const work = mkdtempSync(path.join(tmpdir(), 'launcher-node-'))
  try {
    const archivePath = path.join(work, spec.archive)
    writeFileSync(archivePath, archive)
    const unpacked = path.join(work, 'unpacked')
    mkdirSync(unpacked)
    // Windows 的 tar 不认 zip，只有 PowerShell 的 Expand-Archive 能解；其余平台用系统 tar。
    const extraction = extractCommand(spec, work)
    execFileSync(extraction.command, extraction.args,
      extraction.useCwd ? { cwd: work } : undefined)
    const source = path.join(unpacked, spec.folder, spec.binary)
    if (!existsSync(source)) throw new Error(`压缩包里没有 ${spec.binary}`)

    const dest = path.join(destRoot, spec.output)
    mkdirSync(path.dirname(dest), { recursive: true })
    copyFileSync(source, dest)
    if (spec.unix) chmodSync(dest, 0o755)
    return dest
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function main(args) {
  const [target, outDir] = args
  if (!target) {
    throw new Error('用法：node scripts/bundle-node.mjs <target> [outDir]；target 取 darwin-arm64 / darwin-x64 / linux-arm64 / linux-x64 / win32-x64')
  }
  const dest = await bundleNode(target, outDir)
  console.log(`已放入 ${dest}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

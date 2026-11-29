// 文件用途：统一 GitHub release 安装包命名，并核对五个平台该有的资产齐全。
// release 工作流在生成清单前调用 normalize + verify，公证工作流在覆盖 DMG 前调用 normalize，
// 让清单键、downloadName、release 资产名和公证覆盖用的是同一个文件名，不依赖 GitHub
// 「把空格换成点」的隐式行为。

import { existsSync, readdirSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 平台目录名与文件名里的架构段：沿用构建矩阵的平台名，架构按 Tauri 官方包的写法。
const PLATFORMS = {
  'darwin-arm64': 'aarch64',
  'darwin-x64': 'x64',
  'linux-arm64': 'arm64',
  'linux-x64': 'x64',
  'win32-x64': 'x64',
}

// 每个平台最终只留这些安装包扩展名；其它文件说明整理步骤漏了过滤，直接报错。
const EXTENSIONS = {
  'darwin-arm64': ['.dmg'],
  'darwin-x64': ['.dmg'],
  'linux-arm64': ['.deb', '.AppImage'],
  'linux-x64': ['.deb', '.AppImage'],
  'win32-x64': ['.msi'],
}

// verify 的期望数量：Linux 两种包都要有，其余平台各一种。
const EXPECTED = {
  'darwin-arm64': { '.dmg': 1 },
  'darwin-x64': { '.dmg': 1 },
  'linux-arm64': { '.deb': 1, '.AppImage': 1 },
  'linux-x64': { '.deb': 1, '.AppImage': 1 },
  'win32-x64': { '.msi': 1 },
}

/** 某个平台的资产在发布时的文件名：DSH.Launcher_<版本>_<arch>.<ext>。 */
export function assetName(platform, version, extension) {
  return `DSH.Launcher_${version}_${PLATFORMS[platform]}${extension}`
}

function assetFiles(dir, platform) {
  const platformDir = path.join(dir, platform)
  if (!existsSync(platformDir) || !statSync(platformDir).isDirectory()) return []
  return readdirSync(platformDir)
    .map((name) => path.join(platformDir, name))
    .filter((file) => statSync(file).isFile())
}

/** 扩展名大小写不同（.AppImage / .appimage），比较与计数一律按小写。 */
function knownExtension(platform, file) {
  const ext = path.extname(file)
  const match = EXTENSIONS[platform].find((candidate) => candidate.toLowerCase() === ext.toLowerCase())
  if (!match) {
    throw new Error(`${file} 不在 ${platform} 的安装包扩展名（${EXTENSIONS[platform].join(' / ')}）里`)
  }
  return match
}

/**
 * 把各平台目录里的安装包改名成统一格式，返回改名记录。
 * 已经符合命名的文件不动；同一平台出现重名直接报错，不静默覆盖。
 */
export function normalizeAssets(dir, version) {
  if (!version || !/^[0-9A-Za-z.+-]+$/.test(version)) {
    throw new Error(`版本号无效：${version}`)
  }
  const renamed = []
  for (const platform of Object.keys(PLATFORMS)) {
    const files = assetFiles(dir, platform)
    if (!files.length) continue
    const targets = new Map()
    for (const file of files) {
      const extension = knownExtension(platform, file)
      const next = path.join(dir, platform, assetName(platform, version, extension))
      if (targets.has(next)) throw new Error(`${platform} 有两个 ${extension} 安装包，无法统一命名`)
      targets.set(next, file)
    }
    // 先改成临时名再落到最终名，避免「A→B 而 B 已存在」时互相覆盖。
    const staged = []
    for (const [target, source] of targets) {
      if (source === target) continue
      const temp = `${source}.renaming`
      renameSync(source, temp)
      staged.push([temp, target])
    }
    for (const [temp, target] of staged) {
      renameSync(temp, target)
      const from = path.basename(temp, '.renaming')
      if (from !== path.basename(target)) renamed.push(`${path.join(platform, from)} → ${path.join(platform, path.basename(target))}`)
    }
  }
  return renamed
}

/**
 * 断言五个平台资产齐全且文件名是统一格式；缺一项就把问题列全后抛错。
 * 缺资产会让更新器在某个平台挑不到包，必须在发 release 前挡住。
 */
export function verifyAssets(dir, version) {
  const problems = []
  for (const platform of Object.keys(PLATFORMS)) {
    const files = assetFiles(dir, platform)
    if (!files.length) {
      problems.push(`${platform}：缺少平台目录或目录为空`)
      continue
    }
    const counts = {}
    for (const file of files) {
      const extension = path.extname(file)
      const key = extension.toLowerCase()
      counts[key] = (counts[key] ?? 0) + 1
      const expectedName = assetName(platform, version, extension)
      if (path.basename(file) !== expectedName) {
        problems.push(`${platform}/${path.basename(file)}：命名不是 ${expectedName}`)
      }
    }
    for (const [extension, wanted] of Object.entries(EXPECTED[platform])) {
      const actual = counts[extension.toLowerCase()] ?? 0
      if (actual !== wanted) problems.push(`${platform}：需要 ${wanted} 个 ${extension}，实际 ${actual} 个`)
    }
  }
  if (problems.length) throw new Error(`发布资产不齐：\n${problems.map((line) => `- ${line}`).join('\n')}`)
  return Object.keys(PLATFORMS).length
}

function main(args) {
  const [command, dir, version] = args
  if (!command || !dir) {
    throw new Error('用法：node scripts/ci-normalize-assets.mjs normalize|verify <release-assets 目录> <版本>')
  }
  const from = path.resolve(dir)
  if (!existsSync(from)) throw new Error(`目录不存在：${from}`)
  if (command === 'normalize') {
    if (!version) throw new Error('normalize 需要版本号参数')
    const renamed = normalizeAssets(from, version)
    console.log(renamed.length ? `已统一命名 ${renamed.length} 个资产：\n${renamed.join('\n')}` : '资产命名已经是统一格式')
    return
  }
  if (command === 'verify') {
    if (!version) throw new Error('verify 需要版本号参数')
    const platforms = verifyAssets(from, version)
    console.log(`五个平台资产齐全：${platforms} 个平台，命名与 ${version} 一致`)
    return
  }
  throw new Error(`不认识的命令 ${command}；只支持 normalize / verify`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

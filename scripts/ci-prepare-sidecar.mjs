// 文件用途：构建前把侧车、共享连接引擎和官方 Node 运行时拼进 src-tauri 的随包资源目录。
// build.yml 与 notarize.yml 都调用这一份，避免两条流水线各写一遍 cp 与临时合并配置。
// 前置：共享引擎已检出到 .engine 并装好依赖（需要网络的检出和安装留在工作流里做）。

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleNode, specForTarget } from './bundle-node.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Tauri 在主程序启动时按 resource_dir 下的 sidecar 与 node-runtime 找侧车入口；
// 这里生成的目录名必须与 lib.rs 的候选路径保持一致。
const BUNDLE_RESOURCES = { bundle: { resources: ['sidecar', 'node-runtime'] } }

/**
 * 把侧车与共享引擎复制到 src-tauri/sidecar，并写构建时的临时合并配置。
 * 每次都先清掉目标目录，重跑不会把上一次的残留文件带进安装包。
 */
export function prepareSidecar({ root = ROOT, engineDir = path.join(ROOT, '.engine') } = {}) {
  const srcTauri = path.join(root, 'src-tauri')
  const sidecarSrc = path.join(root, 'sidecar')
  const engineEntry = path.join(engineDir, 'index.cjs')
  if (!existsSync(engineEntry)) {
    throw new Error(`缺少共享连接引擎：${engineEntry}；先检出 WNLUO/dsh-remote-engine 并装依赖`)
  }
  for (const file of ['package.json', 'src/index.js']) {
    if (!existsSync(path.join(sidecarSrc, file))) throw new Error(`缺少 sidecar/${file}`)
  }

  const sidecarDest = path.join(srcTauri, 'sidecar')
  rmSync(sidecarDest, { recursive: true, force: true })
  mkdirSync(path.join(sidecarDest, 'node_modules', 'dsh-remote-engine'), { recursive: true })
  cpSync(path.join(sidecarSrc, 'package.json'), path.join(sidecarDest, 'package.json'))
  cpSync(path.join(sidecarSrc, 'src'), path.join(sidecarDest, 'src'), { recursive: true })
  // 共享引擎整包复制（含已装好的 node_modules），只排除 .git。
  cpSync(engineDir, path.join(sidecarDest, 'node_modules', 'dsh-remote-engine'), {
    recursive: true,
    filter: (source) => path.basename(source) !== '.git',
  })
  writeFileSync(path.join(srcTauri, 'bundle-resources.json'), JSON.stringify(BUNDLE_RESOURCES) + '\n')
  return sidecarDest
}

async function main(args) {
  let nodeTarget = null
  let engineDir = path.join(ROOT, '.engine')
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--node-runtime') {
      nodeTarget = args[i + 1]
      i += 1
      if (!nodeTarget) throw new Error('--node-runtime 需要平台名，例如 darwin-arm64')
      specForTarget(nodeTarget)
    } else if (args[i] === '--engine-dir') {
      engineDir = path.resolve(args[i + 1] || '')
      i += 1
    } else {
      throw new Error(`不认识的参数 ${args[i]}；用法：node scripts/ci-prepare-sidecar.mjs [--node-runtime <target>] [--engine-dir <path>]`)
    }
  }

  prepareSidecar({ root: ROOT, engineDir })
  if (nodeTarget) {
    const dest = await bundleNode(nodeTarget)
    console.log(`已拼装侧车与共享引擎，并放入 ${nodeTarget} 的 Node 运行时：${dest}`)
  } else {
    console.log('已拼装侧车与共享引擎（未打包 Node 运行时）')
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

/**
 * 文件用途：侧车进程入口。装配六个模块并拉起仅回环控制口，不实现任何协议。
 *
 * 主程序负责启动 / 回收本进程，并从 stdout 或控制口状态文件拿到实际控制口地址。
 * 令牌来源优先级：显式参数 > DSH_CONTROL_TOKEN > DSH_CONTROL_TOKEN_FILE 文件内容。
 * 监听成功后把 {pid, port, token, startedAt} 写到控制口状态文件（默认 ~/.dsh/launcher/control.json，
 * 目录 0700、文件 0600）；退出时按 pid 比对后删除，SIGTERM / SIGINT 先关网关与会话再退出。
 * 2026-11-29：装配可用实现；共享包缺失时各模块自己走内置回退。
 * 2026-11-29：支持固定端口与令牌文件，补控制口状态文件的写入 / 回收，信号退出按序收尾。
 */

import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BindingStore } from './binding-store.js'
import { createControlServer, listenControl } from './control-server.js'
import { closeAllSessions } from './transport.js'
import { closeAllGateways } from './local-gateway.js'
import { getRemoteEngine } from './pairing.js'
import {
  controlPortFromEnv,
  controlStateOf,
  controlTokenFileFromEnv,
  parseControlState,
  resolveControlFile,
} from './config.js'

/** 按优先级解析控制口令牌；令牌文件为空视为配置错误，不静默退回空令牌。 */
export async function resolveControlToken(options = {}) {
  if (options.token !== undefined) return String(options.token)
  const env = options.env ?? process.env
  if (env.DSH_CONTROL_TOKEN) return String(env.DSH_CONTROL_TOKEN)
  const tokenFile = controlTokenFileFromEnv(env)
  if (!tokenFile) return ''
  let text
  try {
    text = await readFile(tokenFile, 'utf8')
  } catch (error) {
    throw new Error(`读取控制口令牌文件失败：${tokenFile}（${error.code ?? error.message}）`)
  }
  const token = text.trim()
  if (!token) throw new Error(`控制口令牌文件为空：${tokenFile}`)
  return token
}

/** 控制口状态文件走临时文件 + rename，避免半截内容被 CLI 读到；目录 0700、文件 0600。 */
export async function writeControlStateFile(file, state) {
  const value = controlStateOf(state.pid, state.port, state.token, state.startedAt)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, file)
  return value
}

/** 退出时只删自己写的那份；pid 对不上说明已被别的侧车覆盖，留着不动。 */
export async function removeControlStateFile(file, pid) {
  let state
  try {
    state = parseControlState(await readFile(file, 'utf8'))
  } catch {
    return false
  }
  if (!state || state.pid !== Number(pid)) return false
  try {
    await unlink(file)
    return true
  } catch {
    return false
  }
}

/**
 * 启动侧车并返回控制口地址。控制口状态文件默认写在 DSH_LAUNCHER_CONTROL_FILE 或标准位置；
 * 传入 controlFile: false 可关掉（自检在多实例并行时不互相覆盖）。
 */
export async function startSidecar(options = {}) {
  const token = await resolveControlToken(options)
  const port = options.port !== undefined ? options.port : controlPortFromEnv(options.env ?? process.env)
  const bindingStore = options.bindingStore ?? new BindingStore({ dir: options.dir })
  const server = createControlServer({ ...options, port, token, bindingStore })
  const address = await listenControl(server, { ...options, port })

  const controlFile = options.controlFile === false ? null : resolveControlFile(options.env ?? process.env)
  if (controlFile) {
    await writeControlStateFile(controlFile, {
      pid: process.pid,
      port: address.port,
      token,
      startedAt: new Date().toISOString(),
    })
  }

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await closeAllGateways()
    await closeAllSessions()
    await new Promise((done) => server.close(() => done()))
    if (controlFile) await removeControlStateFile(controlFile, process.pid)
  }

  return Object.assign({}, address, {
    address,
    server,
    close,
    controlFile,
    bindingStore,
    engine: getRemoteEngine() ? 'shared' : 'fallback',
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startSidecar()
    .then((sidecar) => {
      console.log(`侧车控制口已监听 ${sidecar.address.address}:${sidecar.address.port}`)
      let stopping = false
      const shutdown = async () => {
        if (stopping) return
        stopping = true
        try {
          await sidecar.close()
        } catch (error) {
          console.error('侧车退出清理失败', error)
        }
        process.exit(0)
      }
      process.on('SIGTERM', () => { void shutdown() })
      process.on('SIGINT', () => { void shutdown() })
    })
    .catch((error) => {
      console.error('侧车启动失败', error)
      process.exitCode = 1
    })
}

/**
 * 文件用途：侧车控制口的回环约束、端口 / 状态文件路径与纯校验函数。
 *
 * 控制口刻意只允许绑 127.0.0.1，端口默认交给系统分配，再把实际端口回给主程序。
 * 这里全是纯逻辑，不建 socket，便于在自检里直接跑；控制口状态文件读写由 index.js 与 CLI 各自落盘。
 * 2026-11-29：补固定端口、令牌文件、控制口状态文件的纯解析，回环约束保持不变。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const CONTROL_HOST = '127.0.0.1'
export const DEFAULT_CONTROL_PORT = 0

/** 本机侧车运行期文件目录；绑定、控制口状态、日志都在这里。 */
export const DEFAULT_LAUNCHER_DIR = join(homedir(), '.dsh', 'launcher')
export const DEFAULT_CONTROL_FILE = join(DEFAULT_LAUNCHER_DIR, 'control.json')
export const DEFAULT_SIDECAR_LOG = join(DEFAULT_LAUNCHER_DIR, 'sidecar.log')

/** 拒绝任何非回环绑定；写死常量避免日后被配置成 0.0.0.0。 */
export function assertLoopbackHost(host) {
  if (host !== CONTROL_HOST) {
    throw new Error(`控制口只能监听 ${CONTROL_HOST}，收到 ${String(host)}`)
  }
}

/** 解析控制口端口：空值表示交给系统分配，其余必须是 0..65535 的整数。 */
export function parseControlPort(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CONTROL_PORT
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`控制口端口无效：${String(value)}`)
  }
  return port
}

/** 从环境变量取固定控制口端口；DSH_CONTROL_PORT 不设时仍由系统分配。 */
export function controlPortFromEnv(env = process.env) {
  return parseControlPort(env.DSH_CONTROL_PORT)
}

/** 令牌文件路径；DSH_CONTROL_TOKEN_FILE 为空表示不读文件。 */
export function controlTokenFileFromEnv(env = process.env) {
  const value = env.DSH_CONTROL_TOKEN_FILE
  return typeof value === 'string' && value ? resolve(value) : ''
}

/** 控制口状态文件路径；CLI 与侧车共用同一份解析，便于 --control 覆盖。 */
export function resolveControlFile(env = process.env) {
  const value = env.DSH_LAUNCHER_CONTROL_FILE
  return typeof value === 'string' && value ? resolve(value) : DEFAULT_CONTROL_FILE
}

/** 返回给主程序的控制口监听参数；端口 0 表示由系统分配。 */
export function controlBindAddress(port = DEFAULT_CONTROL_PORT) {
  assertLoopbackHost(CONTROL_HOST)
  return { host: CONTROL_HOST, port: parseControlPort(port) }
}

/**
 * 控制口状态文件内容：监听成功后由侧车写，CLI 读它拿端口和令牌。
 * 只保留这四栏，令牌不写日志、不回显。
 * @returns {{pid: number, port: number, token: string, startedAt: string}}
 */
export function controlStateOf(pid, port, token, startedAt) {
  const state = {
    pid: Number(pid),
    port: Number(port),
    token: String(token ?? ''),
    startedAt: String(startedAt ?? new Date().toISOString()),
  }
  if (!Number.isInteger(state.pid) || state.pid <= 0) throw new Error(`控制口状态 pid 无效：${String(pid)}`)
  if (!Number.isInteger(state.port) || state.port <= 0 || state.port > 65535) {
    throw new Error(`控制口状态端口无效：${String(port)}`)
  }
  return state
}

/** 解析控制口状态文件；格式不对返回 null，由调用方决定报错口径。 */
export function parseControlState(text) {
  let raw
  try {
    raw = JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const pid = Number(raw.pid)
  const port = Number(raw.port)
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  if (typeof raw.token !== 'string') return null
  return {
    pid,
    port,
    token: raw.token,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
  }
}

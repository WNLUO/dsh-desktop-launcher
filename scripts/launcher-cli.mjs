#!/usr/bin/env node
/**
 * 文件用途：无界面调试 CLI。一条命令起侧车、加设备、开设备、看状态和线路、诊断、检查更新、看日志。
 *
 * 只依赖 Node 内建模块与仓内纯逻辑（sidecar/src/config.js）。控制口仍然只走 127.0.0.1：
 * 端口与令牌从控制口状态文件读（默认 ~/.dsh/launcher/control.json，0600），请求带本机控制令牌。
 * 默认输出一行 JSON 到 stdout；--human 输出人读文本；进度与错误只走 stderr。
 * 退出码：0 成功 / 1 内部错误 / 2 用法 / 3 未绑定或找不到设备 / 4 线路全不通 / 5 设备离线。
 * 不打印邀请串、票据、凭据、设备密钥或总控令牌。
 */

import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_HOST,
  DEFAULT_SIDECAR_LOG,
  controlPortFromEnv,
  controlStateOf,
  parseControlPort,
  parseControlState,
  resolveControlFile,
} from '../sidecar/src/config.js'

/** 退出码是 CLI 对外的稳定契约，文档与测试都按这张表。 */
export const EXIT = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  UNBOUND: 3,
  ROUTES_DOWN: 4,
  DEVICE_OFFLINE: 5,
})

const CONTROL_TOKEN_HEADER = ['x-dsh', 'control', 'token'].join('-')
const SIDECAR_ENTRY = fileURLToPath(new URL('../sidecar/src/index.js', import.meta.url))
const START_TIMEOUT_MS = 15000
const STOP_TIMEOUT_MS = 5000
const DEFAULT_LOG_LINES = 50

/** CLI 的统一错误：message 给用户，exitCode 决定进程退出码，details 只放可公开的结构。 */
export class CliError extends Error {
  constructor(message, exitCode = EXIT.INTERNAL, code = 'internal_error', details) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
    this.code = code
    this.details = details
  }
}

function usageError(message) {
  return new CliError(message, EXIT.USAGE, 'usage')
}

/** 控制口错误码 → CLI 退出码。未知错误一律按内部错误处理，不吞成成功。 */
export function exitCodeForErrorCode(code) {
  const value = String(code ?? '')
  const lower = value.toLowerCase()
  if (['control_missing', 'control_unavailable', 'device_not_found', 'not_bound', 'unbound', 'unbound_device'].includes(lower)) {
    return EXIT.UNBOUND
  }
  if (['route_unavailable', 'all_routes_failed', 'routes_unavailable', 'remote_connect'].includes(lower)) {
    return EXIT.ROUTES_DOWN
  }
  if (['device_offline', 'offline'].includes(lower)) return EXIT.DEVICE_OFFLINE
  return EXIT.INTERNAL
}

/** 控制口把线路失败明细拼成 "通道:错误码"（也接受对象），统一成 {channel, errorCode}。 */
export function parseRouteDetails(details) {
  if (!Array.isArray(details)) return []
  const parsed = []
  for (const item of details) {
    if (typeof item === 'string') {
      const at = item.indexOf(':')
      parsed.push(at > 0
        ? { channel: item.slice(0, at), errorCode: item.slice(at + 1) }
        : { channel: 'route', errorCode: item })
      continue
    }
    if (item && typeof item === 'object') {
      const channel = item.channel ?? item.route ?? item.name
      const errorCode = item.errorCode ?? item.code ?? item.error
      parsed.push({
        channel: String(channel ?? 'route'),
        errorCode: String(errorCode ?? 'UNKNOWN'),
      })
    }
  }
  return parsed
}

/** 浏览器导航头：共享入口按这些头校验同源、避免 fetch 默认的 cors 语义。 */
export function browserNavigationHeaders(host) {
  return {
    host,
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'none',
    accept: 'text/html',
  }
}

const TITLE_PATTERN = /<title[^>]*>([\s\S]*?)<\/title>/i
const HTML_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
    const key = entity.toLowerCase()
    if (key.startsWith('#x')) return String.fromCodePoint(Number.parseInt(key.slice(2), 16))
    if (key.startsWith('#')) return String.fromCodePoint(Number.parseInt(key.slice(1), 10))
    return HTML_ENTITIES[key] ?? whole
  })
}

/** 从校验页提取标题；没有标题就回空串，不把整页内容带出来。 */
export function extractTitle(html) {
  const match = TITLE_PATTERN.exec(String(html ?? ''))
  if (!match) return ''
  return decodeEntities(match[1]).replace(/\s+/g, ' ').trim()
}

/** 参数解析是纯函数：返回 command / positionals / options，非法用法抛退出码 2 的错误。 */
export function parseArgv(argv) {
  const options = { human: false, probe: false, help: false }
  const words = []
  const takeValue = (name, index) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw usageError(`参数 ${name} 缺少取值`)
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-') {
      words.push(arg)
      continue
    }
    if (!arg.startsWith('-')) {
      words.push(arg)
      continue
    }
    switch (arg) {
      case '--human':
        options.human = true
        break
      case '--probe':
        options.probe = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      case '--control':
        options.control = takeValue(arg, index)
        index += 1
        break
      case '--dir':
        options.dir = takeValue(arg, index)
        index += 1
        break
      case '--port':
        options.port = takeValue(arg, index)
        index += 1
        break
      case '--current':
        options.current = takeValue(arg, index)
        index += 1
        break
      case '--version':
        options.version = takeValue(arg, index)
        index += 1
        break
      case '-n':
        options.lines = takeValue(arg, index)
        index += 1
        break
      default:
        throw usageError(`未知参数：${arg}`)
    }
  }

  if (options.help) return { command: 'help', positionals: [], options }

  const [group, sub, ...rest] = words
  const need = (count, text) => {
    if (words.length < count) throw usageError(text)
  }
  const noRest = (text) => {
    if (rest.length) throw usageError(text)
  }

  switch (group) {
    case 'help':
      return { command: 'help', positionals: [], options }
    case 'sidecar': {
      if (sub === 'start') {
        noRest('用法：sidecar start [--port N] [--dir DIR]')
        try {
          parseControlPort(options.port ?? '')
        } catch (error) {
          throw usageError(error.message)
        }
        return { command: 'sidecar.start', positionals: [], options }
      }
      if (sub === 'stop') {
        noRest('用法：sidecar stop')
        return { command: 'sidecar.stop', positionals: [], options }
      }
      if (sub === 'status') {
        noRest('用法：sidecar status')
        return { command: 'sidecar.status', positionals: [], options }
      }
      throw usageError('用法：sidecar start|stop|status')
    }
    case 'device': {
      if (sub === 'list') {
        noRest('用法：device list')
        return { command: 'device.list', positionals: [], options }
      }
      if (sub === 'add') {
        need(3, '用法：device add <邀请串|->')
        if (rest.length !== 1) throw usageError('用法：device add <邀请串|->')
        return { command: 'device.add', positionals: [rest[0]], options }
      }
      if (sub === 'open' || sub === 'close' || sub === 'remove') {
        need(3, `用法：device ${sub} <instanceId>`)
        if (rest.length !== 1) throw usageError(`用法：device ${sub} <instanceId>`)
        return { command: `device.${sub}`, positionals: [rest[0]], options }
      }
      throw usageError('用法：device list|add|open|close|remove')
    }
    case 'route': {
      if (sub === 'status') {
        noRest('用法：route status')
        return { command: 'route.status', positionals: [], options }
      }
      throw usageError('用法：route status')
    }
    case 'update': {
      if (sub === 'check') {
        noRest('用法：update check [--current 0.1.2]')
        return { command: 'update.check', positionals: [], options }
      }
      if (sub === 'install') {
        noRest('用法：update install --version X [--current 0.1.2]')
        if (!options.version) throw usageError('update install 需要 --version X')
        return { command: 'update.install', positionals: [], options }
      }
      throw usageError('用法：update check|install')
    }
    case 'status':
      if (sub !== undefined) throw usageError('用法：status')
      return { command: 'status', positionals: [], options }
    case 'diag':
      if (!sub) throw usageError('用法：diag <instanceId> [--probe]')
      noRest('用法：diag <instanceId> [--probe]')
      return { command: 'diag', positionals: [sub], options }
    case 'logs': {
      if (words.length > 1) throw usageError('用法：logs [-n N]')
      const lines = options.lines === undefined ? DEFAULT_LOG_LINES : Number(options.lines)
      if (!Number.isInteger(lines) || lines <= 0) throw usageError('日志行数必须是正整数')
      options.lines = lines
      return { command: 'logs', positionals: [], options }
    }
    default:
      throw usageError(group ? `未知子命令：${words.join(' ')}` : '缺少子命令')
  }
}

export function usageText() {
  return [
    '用法：dsh-launcher <子命令> [选项]',
    '',
    '子命令：',
    '  sidecar start [--port N] [--dir DIR]  后台起侧车，日志写 ~/.dsh/launcher/sidecar.log',
    '  sidecar stop                          停掉控制口状态文件里记录的侧车',
    '  sidecar status                        看侧车是否在运行',
    '  status                                调控制口 status 路由',
    '  device list                           已绑定设备',
    '  device add <邀请串|->                 添加设备，- 从 stdin 读邀请串',
    '  device open <instanceId>              打开设备并校验本机入口',
    '  device close <instanceId>             关闭设备窗口',
    '  device remove <instanceId>            移除设备绑定',
    '  diag <instanceId> [--probe]           设备诊断，--probe 让侧车实测线路',
    '  route status                          看线路和总控订阅',
    '  update check [--current 0.1.2]        检查更新',
    '  update install --version X            只下载更新包并回路径，不启动系统安装器',
    '  logs [-n N]                           tail 侧车日志，默认 50 行',
    '',
    '全局选项：',
    '  --control <path>   控制口状态文件，默认 ~/.dsh/launcher/control.json',
    '  --dir <DIR>        覆盖绑定目录（sidecar start 用）',
    '  --human            输出人读文本；默认一行 JSON',
    '  --help             显示本说明',
    '',
    '退出码：0 成功 / 1 内部错误 / 2 用法 / 3 未绑定或找不到设备 / 4 线路全不通 / 5 设备离线',
  ].join('\n')
}

function resolveControlPath(options) {
  return options.control ? resolve(options.control) : resolveControlFile(process.env)
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** 读控制口状态文件；不存在按「未绑定」处理（退出码 3）。 */
export async function readControlFile(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new CliError(`找不到控制口状态文件 ${file}，先执行 sidecar start`, EXIT.UNBOUND, 'control_missing')
    }
    throw new CliError(`读取控制口状态文件失败：${error.message}`, EXIT.INTERNAL, 'control_unreadable')
  }
  const state = parseControlState(text)
  if (!state) throw new CliError(`控制口状态文件格式无效：${file}`, EXIT.INTERNAL, 'control_invalid')
  return state
}

/** 静默读：启动轮询和停侧车时用，读不到就返回 null 继续等。 */
async function readControlFileQuiet(file) {
  try {
    return await readControlFile(file)
  } catch {
    return null
  }
}

/** 写控制口状态文件（测试与排查用）：目录 0700、文件 0600，覆盖前先写临时文件。 */
export async function writeControlFile(file, state) {
  const value = controlStateOf(state.pid, state.port, state.token, state.startedAt)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, file)
  return value
}

/** 只删 pid 对得上的状态文件，不误删别的侧车写的。 */
export async function removeControlFile(file, pid) {
  const state = await readControlFileQuiet(file)
  if (!state || state.pid !== Number(pid)) return false
  try {
    await unlink(file)
    return true
  } catch {
    return false
  }
}

/** 本机控制口 POST；非 2xx 按控制口错误码转成 CliError。 */
export async function requestControl(control, route, body = {}, options = {}) {
  const payload = JSON.stringify(body ?? {})
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  }
  if (control.token) headers[CONTROL_TOKEN_HEADER] = control.token
  const timeoutMs = options.timeoutMs ?? 15000

  return await new Promise((done, fail) => {
    const request = http.request({
      host: CONTROL_HOST,
      port: control.port,
      path: `/${encodeURIComponent(route)}`,
      method: 'POST',
      headers,
      timeout: timeoutMs,
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try {
          parsed = text ? JSON.parse(text) : {}
        } catch {
          parsed = null
        }
        if (response.statusCode >= 200 && response.statusCode < 300) {
          done(parsed ?? {})
          return
        }
        const code = parsed?.error ?? `http_${response.statusCode}`
        const message = parsed?.message ?? `控制口返回 HTTP ${response.statusCode}`
        fail(new CliError(message, exitCodeForErrorCode(code), code, parsed?.details))
      })
    })
    request.on('timeout', () => request.destroy(new Error('控制口请求超时')))
    request.on('error', (error) => {
      if (error instanceof CliError) {
        fail(error)
        return
      }
      if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOENT'].includes(error.code)) {
        fail(new CliError(`侧车控制口不可达（127.0.0.1:${control.port}），侧车可能已退出`, EXIT.UNBOUND, 'control_unavailable'))
        return
      }
      fail(new CliError(`控制口请求失败：${error.message}`, EXIT.INTERNAL, 'control_request_failed'))
    })
    request.end(payload)
  })
}

/** 读本机一次性入口；host 头精确用 URL 的 host:port，按浏览器导航语义发。 */
function requestGateway(url, headers) {
  const target = new URL(url)
  if (target.protocol !== 'http:') {
    throw new CliError(`本机入口不是回环 http 地址：${url}`, EXIT.INTERNAL, 'invalid_gateway_url')
  }
  return new Promise((done, fail) => {
    const request = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers,
      timeout: 10000,
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        done({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    request.on('timeout', () => request.destroy(new Error('本机入口请求超时')))
    request.on('error', (error) => {
      fail(new CliError(`本机入口请求失败：${error.message}`, EXIT.INTERNAL, 'gateway_request_failed'))
    })
    request.end()
  })
}

function cookiesFrom(headers) {
  const value = headers?.['set-cookie']
  const list = Array.isArray(value) ? value : value ? [value] : []
  return list.map((cookie) => String(cookie).split(';')[0]).filter(Boolean).join('; ')
}

/**
 * 按浏览器导航流程访问一次性入口：303 收 cookie，再 GET / 校验 200 HTML。
 * 返回 {ok, url, status, title}；入口地址只在结果里，cookie 不输出。
 */
export async function openGatewayEntry(url, options = {}) {
  const request = options.request ?? requestGateway
  const target = new URL(url)
  const first = await request(url, browserNavigationHeaders(target.host))
  let page = first
  if ([302, 303, 307, 308].includes(first.status)) {
    const location = first.headers?.location ?? '/'
    const next = new URL(location, url)
    if (next.host !== target.host) {
      throw new CliError('本机入口重定向到了别的地址，拒绝跟随', EXIT.INTERNAL, 'gateway_redirect_host')
    }
    const headers = browserNavigationHeaders(next.host)
    const cookie = cookiesFrom(first.headers)
    if (cookie) headers.cookie = cookie
    page = await request(next.href, headers)
  }
  if (page.status !== 200) {
    throw new CliError(`本机入口校验失败：HTTP ${page.status}`, EXIT.INTERNAL, 'gateway_not_ready')
  }
  return { ok: true, url, status: page.status, title: extractTitle(page.body) }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function resolveControl(options) {
  const file = resolveControlPath(options)
  const control = await readControlFile(file)
  return { file, control }
}

async function startSidecarCommand(options) {
  const controlPath = resolveControlPath(options)
  const port = parseControlPort(options.port !== undefined ? options.port : process.env.DSH_CONTROL_PORT)
  const existing = await readControlFileQuiet(controlPath)
  if (existing && isProcessAlive(existing.pid)) {
    throw new CliError(`侧车已在运行（pid ${existing.pid}，端口 ${existing.port}），先执行 sidecar stop`, EXIT.INTERNAL, 'already_running')
  }
  if (existing) await unlink(controlPath).catch(() => {})

  const logPath = DEFAULT_SIDECAR_LOG
  await mkdir(dirname(logPath), { recursive: true, mode: 0o700 })
  const logHandle = await open(logPath, 'a', 0o600)

  const env = {
    ...process.env,
    DSH_CONTROL_PORT: String(port),
    DSH_LAUNCHER_CONTROL_FILE: controlPath,
  }
  if (options.dir) env.DSH_LAUNCHER_DIR = resolve(options.dir)
  // 没显式配置令牌就现场生成一枚，只经环境变量进侧车、落 0600 状态文件，不上命令行。
  if (!env.DSH_CONTROL_TOKEN && !env.DSH_CONTROL_TOKEN_FILE) {
    env.DSH_CONTROL_TOKEN = randomBytes(16).toString('hex')
  }

  let child
  try {
    child = spawn(process.execPath, [SIDECAR_ENTRY], {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env,
    })
  } finally {
    await logHandle.close()
  }
  child.unref()

  let exited = null
  child.once('exit', (code, signal) => { exited = { code, signal } })
  child.once('error', (error) => { exited = { code: null, signal: null, error } })

  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = await readControlFileQuiet(controlPath)
    if (state?.pid === child.pid) return { pid: child.pid, port: state.port }
    if (exited) {
      const reason = exited.error?.message ?? `退出码 ${exited.code ?? 'null'}`
      throw new CliError(`侧车启动失败（${reason}），日志：${logPath}`, EXIT.INTERNAL, 'sidecar_failed')
    }
    await delay(100)
  }
  throw new CliError(`侧车在 ${START_TIMEOUT_MS / 1000} 秒内没有写出控制口状态文件，日志：${logPath}`, EXIT.INTERNAL, 'sidecar_timeout')
}

async function stopSidecarCommand(options) {
  const controlPath = resolveControlPath(options)
  const state = await readControlFileQuiet(controlPath)
  if (!state) throw new CliError(`侧车未启动（找不到 ${controlPath}）`, EXIT.UNBOUND, 'control_missing')
  if (!isProcessAlive(state.pid)) {
    await removeControlFile(controlPath, state.pid)
    return { ok: true, pid: state.pid, port: state.port, stopped: false, stale: true }
  }
  try {
    process.kill(state.pid, 'SIGTERM')
  } catch (error) {
    if (error.code !== 'ESRCH') {
      throw new CliError(`停止侧车失败：${error.message}`, EXIT.INTERNAL, 'sidecar_stop_failed')
    }
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (Date.now() < deadline && isProcessAlive(state.pid)) await delay(100)
  if (isProcessAlive(state.pid)) {
    throw new CliError(`侧车 ${STOP_TIMEOUT_MS / 1000} 秒内没有退出（pid ${state.pid}）`, EXIT.INTERNAL, 'sidecar_stop_timeout')
  }
  await removeControlFile(controlPath, state.pid)
  return { ok: true, pid: state.pid, port: state.port, stopped: true }
}

async function sidecarStatusCommand(options) {
  const controlPath = resolveControlPath(options)
  const state = await readControlFileQuiet(controlPath)
  if (!state) {
    return { result: { running: false, control: controlPath }, exitCode: EXIT.UNBOUND }
  }
  const running = isProcessAlive(state.pid)
  return {
    result: {
      running,
      pid: state.pid,
      port: state.port,
      startedAt: state.startedAt,
      control: controlPath,
      ...(running ? {} : { stale: true }),
    },
    exitCode: running ? EXIT.OK : EXIT.UNBOUND,
  }
}

async function deviceOpenCommand(options, instanceId) {
  const { control } = await resolveControl(options)
  let opened
  try {
    opened = await requestControl(control, 'device.open', { instanceId }, { timeoutMs: 60000 })
  } catch (error) {
    if (error instanceof CliError && error.exitCode === EXIT.ROUTES_DOWN) {
      return {
        result: {
          ok: false,
          url: '',
          status: 0,
          error: { code: error.code, message: error.message },
          routes: parseRouteDetails(error.details),
        },
        exitCode: EXIT.ROUTES_DOWN,
      }
    }
    throw error
  }
  const url = String(opened?.url ?? '')
  if (!url) throw new CliError('控制口没有返回本机入口地址', EXIT.INTERNAL, 'gateway_url_missing')
  const checked = await openGatewayEntry(url)
  return { result: checked, exitCode: EXIT.OK }
}

async function dispatch(parsed) {
  const { command, positionals, options } = parsed
  switch (command) {
    case 'help':
      return { stdout: usageText(), exitCode: EXIT.OK }
    case 'sidecar.start':
      return { result: await startSidecarCommand(options), exitCode: EXIT.OK }
    case 'sidecar.stop':
      return { result: await stopSidecarCommand(options), exitCode: EXIT.OK }
    case 'sidecar.status':
      return await sidecarStatusCommand(options)
    case 'logs': {
      let text
      try {
        text = await readFile(DEFAULT_SIDECAR_LOG, 'utf8')
      } catch (error) {
        if (error.code === 'ENOENT') throw new CliError(`日志不存在：${DEFAULT_SIDECAR_LOG}`, EXIT.UNBOUND, 'log_missing')
        throw new CliError(`读取日志失败：${error.message}`, EXIT.INTERNAL, 'log_unreadable')
      }
      const lines = text.split('\n')
      if (lines[lines.length - 1] === '') lines.pop()
      return {
        result: { path: DEFAULT_SIDECAR_LOG, lines: lines.slice(-options.lines) },
        exitCode: EXIT.OK,
      }
    }
    case 'device.add': {
      let invitation = positionals[0]
      if (invitation === '-') invitation = await readStdin()
      invitation = String(invitation ?? '').trim()
      if (!invitation) throw usageError('邀请串为空：用 device add <邀请串> 或 device add - 从 stdin 读')
      const { control } = await resolveControl(options)
      const response = await requestControl(control, 'device.add', { invitation }, { timeoutMs: 60000 })
      return { result: { ok: true, device: response?.device ?? response }, exitCode: EXIT.OK }
    }
    case 'device.open':
      return await deviceOpenCommand(options, positionals[0])
    case 'device.list': {
      const { control } = await resolveControl(options)
      const response = await requestControl(control, 'device.list', {})
      return { result: response, exitCode: EXIT.OK }
    }
    case 'device.close':
    case 'device.remove': {
      const { control } = await resolveControl(options)
      const route = command === 'device.close' ? 'device.close' : 'device.remove'
      const response = await requestControl(control, route, { instanceId: positionals[0] })
      return { result: { ok: true, instanceId: positionals[0], ...response }, exitCode: EXIT.OK }
    }
    case 'status': {
      const { control } = await resolveControl(options)
      return { result: await requestControl(control, 'status', {}), exitCode: EXIT.OK }
    }
    case 'diag': {
      const { control } = await resolveControl(options)
      const body = { instanceId: positionals[0] }
      if (options.probe) body.probe = true
      return { result: await requestControl(control, 'diag', body, { timeoutMs: 120000 }), exitCode: EXIT.OK }
    }
    case 'route.status': {
      const { control } = await resolveControl(options)
      return { result: await requestControl(control, 'route.status', {}), exitCode: EXIT.OK }
    }
    case 'update.check': {
      const { control } = await resolveControl(options)
      const body = { currentVersion: options.current ?? '' }
      return { result: await requestControl(control, 'update.check', body, { timeoutMs: 60000 }), exitCode: EXIT.OK }
    }
    case 'update.install': {
      const { control } = await resolveControl(options)
      const body = { version: options.version, currentVersion: options.current ?? '' }
      const response = await requestControl(control, 'update.install', body, { timeoutMs: 300000 })
      return { result: { ok: true, version: response?.version, file: response?.file }, exitCode: EXIT.OK }
    }
    default:
      throw usageError(`未实现的子命令：${command}`)
  }
}

/** --human 的人读输出；未知形状退回一行 JSON，不丢信息。 */
export function formatHuman(command, result) {
  switch (command) {
    case 'sidecar.start':
      return `侧车已启动 pid=${result.pid} port=${result.port}`
    case 'sidecar.stop':
      return result.stopped === false ? `侧车本来就不在运行（pid=${result.pid}）` : `侧车已停止 pid=${result.pid}`
    case 'sidecar.status':
      return result.running
        ? `侧车运行中 pid=${result.pid} port=${result.port} startedAt=${result.startedAt || '未知'}`
        : `侧车未运行（状态文件：${result.control}）`
    case 'device.list': {
      const devices = Array.isArray(result?.devices) ? result.devices : []
      if (!devices.length) return '没有已绑定设备'
      return devices.map((device) => `${device.instanceId}\t${device.name ?? ''}\t${device.status ?? ''}`).join('\n')
    }
    case 'device.add': {
      const device = result?.device ?? {}
      return `已添加 ${device.name ?? ''}（${device.instanceId ?? ''}）状态 ${device.status ?? '未知'}`
    }
    case 'device.open':
      return result.ok
        ? `已打开 ${result.url}\nHTTP ${result.status} 标题：${result.title || '（无）'}`
        : `打开失败：${result.error?.message ?? '线路不可用'}\n${formatRouteFailures(result.routes)}`
    case 'device.close':
      return `已关闭 ${result.instanceId}`
    case 'device.remove':
      return `已移除 ${result.instanceId}`
    case 'status':
      return formatStatus(result)
    case 'diag':
      return formatDiag(result)
    case 'route.status':
      return formatRouteStatus(result)
    case 'update.check':
      return `当前 ${result.currentVersion}，清单 ${result.manifestVersion}，${result.available ? '有更新' : '已是最新'}`
    case 'update.install':
      return `已下载 ${result.version}：${result.file}`
    case 'logs':
      return Array.isArray(result?.lines) ? result.lines.join('\n') : ''
    default:
      return JSON.stringify(result)
  }
}

function formatRouteFailures(routes) {
  if (!Array.isArray(routes) || !routes.length) return '（控制口没有返回线路错误明细）'
  return routes.map((route) => `${route.channel}: ${route.errorCode}`).join('\n')
}

function formatStatus(result) {
  const sidecar = result?.sidecar ?? {}
  const lines = [
    `侧车：pid=${sidecar.pid ?? '?'} port=${sidecar.port ?? '?'} startedAt=${sidecar.startedAt ?? '?'} engine=${sidecar.engine ?? '?'}`,
  ]
  const count = (value) => (Array.isArray(value) ? value.length : Object.keys(value ?? {}).length)
  lines.push(`绑定：${count(result?.bindings)} 台`)
  lines.push(`网关：${count(result?.gateways)} 个`)
  lines.push(`订阅：${count(result?.subscriptions)} 条`)
  return lines.join('\n')
}

function formatDeviceRoutes(device) {
  const routes = Array.isArray(device?.routes) ? device.routes : []
  if (!routes.length) return '无线路'
  return routes.map((route) => `${route.channel ?? 'route'}:${route.url ?? ''}`).join('，')
}

function formatRouteStatus(result) {
  const devices = Array.isArray(result?.devices) ? result.devices : []
  if (!devices.length) return '没有已绑定设备'
  return devices
    .map((device) => `${device.instanceId}\t${device.name ?? ''}\t${device.status ?? ''}\t${formatDeviceRoutes(device)}`)
    .join('\n')
}

function formatDiag(result) {
  const device = result?.device ?? {}
  const directory = result?.directory ?? {}
  const lines = [
    `设备：${device.name ?? ''}（${device.instanceId ?? '未知'}）状态 ${device.status ?? '未知'}`,
    `线路：${formatDeviceRoutes(device)}`,
    `总控：${directory.reachable ? '可达' : '不可达'}，设备${directory.online === true ? '在线' : directory.online === false ? '离线' : '未确认'}，地址 ${Array.isArray(directory.addresses) ? directory.addresses.length : 0} 个`,
  ]
  if (result?.connections) {
    const connections = Array.isArray(result.connections) ? result.connections.length : Object.keys(result.connections).length
    lines.push(`连接：${connections} 条`)
  }
  return lines.join('\n')
}

async function main(argv) {
  const parsed = parseArgv(argv)
  if (parsed.command === 'help') {
    process.stdout.write(`${usageText()}\n`)
    return EXIT.OK
  }
  try {
    const { result, stdout, exitCode = EXIT.OK } = await dispatch(parsed)
    if (stdout !== undefined) process.stdout.write(`${stdout}\n`)
    else if (parsed.options.human) process.stdout.write(`${formatHuman(parsed.command, result)}\n`)
    else process.stdout.write(`${JSON.stringify(result)}\n`)
    return exitCode
  } catch (error) {
    const cliError = error instanceof CliError
      ? error
      : new CliError(error?.message ?? String(error), EXIT.INTERNAL, error?.code ?? 'internal_error')
    if (parsed.options.human) {
      process.stderr.write(`错误：${cliError.message}\n`)
      if (Array.isArray(cliError.details) && cliError.details.length) {
        process.stderr.write(`${formatRouteFailures(parseRouteDetails(cliError.details))}\n`)
      }
    } else {
      const payload = { ok: false, error: { code: cliError.code, message: cliError.message } }
      if (Array.isArray(cliError.details) && cliError.details.length) {
        payload.error.routes = parseRouteDetails(cliError.details)
      }
      process.stderr.write(`${JSON.stringify(payload)}\n`)
    }
    return cliError.exitCode
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({ ok: false, error: { code: 'internal_error', message: error?.message ?? String(error) } })}\n`)
      process.exitCode = EXIT.INTERNAL
    })
}

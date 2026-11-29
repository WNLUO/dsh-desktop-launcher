/**
 * 文件用途：对远端建立连接与隧道会合的接口占位。
 *
 * 隧道和点对点两条通道复用随包携带的 tailcat 助手，地址由助手现场会合，不写进
 * 绑定串。远端隧道握手、探测与远程控制委托共享连接引擎；本机直连的 socket/http
 * 通道仍由本文件维护，控制口只管会话生命周期。
 * 2026-11-29：填入可注入通道与 WebSocket 会话；远端连接能力改为委托共享包。
 */

import { randomBytes } from 'node:crypto'
import { normalizeChannel } from './router.js'
import { getRemoteEngine } from './pairing.js'

const RESPONSE_TIMEOUT_MS = 15_000
const sessions = new Map()

function openInjectedChannel(channel) {
  let closed = false
  return {
    send(message) {
      if (closed) return Promise.reject(new Error('会话已关闭'))
      return Promise.resolve(channel.send(message))
    },
    handleRequest: typeof channel.handleRequest === 'function'
      ? (request, response) => channel.handleRequest(request, response)
      : null,
    close: async () => {
      closed = true
      if (typeof channel.close === 'function') await channel.close()
    },
  }
}

function openHttpChannel(url) {
  const base = `${url}/`
  const forwardHeaders = (headers) => {
    const out = {}
    for (const name of ['accept', 'content-type', 'authorization']) {
      if (headers[name]) out[name] = headers[name]
    }
    return out
  }
  return {
    async send(message) {
      const target = new URL(message.path ?? '/', base)
      const response = await fetch(target, {
        method: message.method ?? 'POST',
        headers: { 'content-type': 'application/json', ...forwardHeaders(message.headers ?? {}) },
        body: JSON.stringify(message),
      })
      return response.json()
    },
    async handleRequest(request, response) {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const upstream = await fetch(new URL(request.url ?? '/', base), {
        method: request.method,
        headers: forwardHeaders(request.headers),
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : Buffer.concat(chunks),
      })
      const headers = {}
      for (const [name, value] of upstream.headers) {
        if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(name)) headers[name] = value
      }
      response.writeHead(upstream.status, headers)
      response.end(Buffer.from(await upstream.arrayBuffer()))
    },
    close: async () => {},
  }
}

function openWebSocketChannel(url) {
  const Socket = globalThis.WebSocket
  if (typeof Socket !== 'function') throw new Error('当前运行时没有 WebSocket，无法拨该线路')

  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new Socket(url)
    } catch (error) {
      reject(error)
      return
    }
    const pending = new Map()
    let nextId = 1
    let settled = false

    const fail = (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
      pending.clear()
    }

    const channel = {
      send(message) {
        return new Promise((accept, decline) => {
          const id = nextId++
          const timer = setTimeout(() => {
            pending.delete(id)
            decline(new Error('线路响应超时'))
          }, RESPONSE_TIMEOUT_MS)
          pending.set(id, { accept, decline, timer })
          try {
            socket.send(JSON.stringify({ id, ...message }))
          } catch (error) {
            clearTimeout(timer)
            pending.delete(id)
            decline(error)
          }
        })
      },
      close: async () => socket.close(),
    }

    socket.addEventListener('open', () => {
      if (!settled) {
        settled = true
        resolve(channel)
      }
    })
    socket.addEventListener('error', () => fail(new Error('线路连接失败')))
    socket.addEventListener('close', () => fail(new Error('线路已关闭')))
    socket.addEventListener('message', (event) => {
      let reply
      try {
        reply = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
      } catch {
        return
      }
      const entry = pending.get(reply?.id)
      if (!entry) return
      pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.error) entry.decline(new Error(String(reply.error)))
      else entry.accept(reply.result)
    })
  })
}

/**
 * @param {object} candidate 一条线路候选
 * @param {object} credentials 本机凭据区里取出的会话凭据
 * @returns {Promise<{sessionId: string}>}
 */
export async function connect(candidate, credentials = {}) {
  const raw = typeof candidate === 'string' ? { url: candidate } : candidate
  const url = String(raw?.url ?? '').trim().replace(/\/+$/, '')
  if (!url) throw new Error('线路缺少地址')

  const injected = [raw?.channel, credentials?.channel]
    .find((value) => value && typeof value.send === 'function') ?? null
  const channel = injected
    ? openInjectedChannel(injected)
    : /^https?:\/\//i.test(url)
      ? openHttpChannel(url)
      : await openWebSocketChannel(url)

  const sessionId = `s-${randomBytes(12).toString('base64url')}`
  sessions.set(sessionId, {
    sessionId,
    instanceId: String(credentials?.instanceId ?? ''),
    url,
    channel: normalizeChannel(raw?.channel ?? raw?.kind ?? ''),
    send: channel.send,
    handleRequest: channel.handleRequest,
    close: channel.close,
  })
  return { sessionId }
}

export function getSession(sessionId) {
  return sessions.get(String(sessionId ?? '')) || null
}

export function listSessions() {
  return [...sessions.values()].map(({ sessionId, instanceId, url, channel }) => ({
    sessionId, instanceId, url, channel,
  }))
}

export async function disconnect(sessionId) {
  const session = getSession(sessionId)
  if (!session) return false
  sessions.delete(session.sessionId)
  await session.close()
  return true
}

export async function revokeSessionsForInstance(instanceId) {
  const ids = [...sessions.values()]
    .filter((session) => session.instanceId === instanceId)
    .map((session) => session.sessionId)
  for (const id of ids) await disconnect(id)
  return ids
}

export async function closeAllSessions() {
  const ids = [...sessions.keys()]
  for (const id of ids) await disconnect(id)
}

/* ── 远端连接能力：协议归共享包，这里只做取用与报错 ─────────────────── */

function remoteApi(name) {
  const engine = getRemoteEngine()
  if (!engine || typeof engine[name] !== 'function') throw new Error(`共享连接引擎不可用：缺少 ${name}`)
  return engine[name]
}

/** @returns {Promise<{stream?: object, host: object}>} 加密流与远端网页元信息 */
export function openRemoteStream(binding, route, options = {}) {
  return remoteApi('openRemoteStream')(binding, route, options)
}

/** @returns {Promise<number>} 探测耗时，单位毫秒 */
export function probeRemote(binding, route, options = {}) {
  return remoteApi('probeRemote')(binding, route, options)
}

/** @returns {Promise<unknown>} 远端控制口返回值 */
export function callRemoteControl(binding, route, control, options = {}) {
  return remoteApi('callRemoteControl')(binding, route, control, options)
}

/* ── 按共享策略逐条拨线路：每种通道都试到，失败证据留给诊断 ─────────── */

const PROBE_CONCURRENCY = 4

/** 多条线路都失败时挑一个最有信息量的错误码：终态 > 诊断类 > 唯一的那个，其余按连通失败。 */
const TERMINAL_CODES = ['REMOTE_REVOKED', 'REMOTE_EXPIRED', 'REMOTE_AUTH', 'REMOTE_VERSION']
const DIAGNOSTIC_CODES = ['REMOTE_PROXY', 'REMOTE_PROXY_CONFIGURED', 'REMOTE_INTERCEPTED', 'REMOTE_HELPER_RESTARTING']

export function pickErrorCode(codes) {
  const unique = [...new Set(codes.filter(Boolean))]
  if (!unique.length) return 'REMOTE_CONNECT'
  if (unique.length === 1) return unique[0]
  for (const code of TERMINAL_CODES) if (unique.includes(code)) return code
  for (const code of DIAGNOSTIC_CODES) if (unique.includes(code)) return code
  return 'REMOTE_CONNECT'
}

/**
 * 并发逐条探测所有候选（每批最多 4 条），每条都真拨一次。
 * 单条失败不抛：结果里带错误码，供调用方排序、诊断与 details 回传。
 *
 * @returns {Promise<Array<{route: object, ok: boolean, latencyMs: number|null, code: string|null}>>}
 */
export async function probeRoutes(binding, candidates, probe, options = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((route) => route && route.url)
  if (!list.length) return []
  if (typeof probe !== 'function') throw new Error('共享连接引擎不可用：缺少 probeRemote')
  const results = new Array(list.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < list.length) {
      const index = cursor++
      const route = list[index]
      try {
        const ms = await probe(binding, route, { expiresAt: options.expiresAt })
        results[index] = { route, ok: true, latencyMs: Number.isFinite(ms) ? Math.round(ms) : null, code: null }
      } catch (error) {
        results[index] = { route, ok: false, latencyMs: null, code: error?.code || 'REMOTE_CONNECT' }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, list.length) }, worker))
  return results
}

/**
 * 按已排好的候选顺序打开第一条能用的远端加密流。
 *
 * - 有探测器（生产：共享 probeRemote）时先并发逐条探测，每种通道都真拨一次；探测通过的按
 *   时延排队先开，剩下的仍留作后备，绝不截断候选。
 * - 没有探测器（自检注入假实现）时按顺序逐条开，同样不截断。
 * - 每条线路的时延与错误码都记进证据，全部失败时随 error.details 原样交回控制口。
 *
 * @param {object} binding 绑定 + 本机凭据
 * @param {Array<{url: string, channel: string}>} candidates 已排好序的候选
 * @param {{openStream?: Function, probe?: Function|null, expiresAt?: number,
 *          onProbeResult?: Function, onOpenSuccess?: Function, onOpenFailure?: Function}} [options]
 * @returns {Promise<{stream: object, host: object, route: object, latencyMs: number|null}>}
 */
export async function openFirstRemoteStream(binding, candidates, options = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((route) => route && route.url)
  const openStream = options.openStream ?? openRemoteStream
  const probe = options.probe ?? null
  const evidence = new Map()
  const record = (route, entry) => {
    evidence.set(`${route.channel}|${route.url}`, {
      url: route.url,
      channel: route.channel,
      ok: Boolean(entry.ok),
      latencyMs: entry.ok && Number.isFinite(entry.latencyMs) ? entry.latencyMs : null,
      code: entry.ok ? null : entry.code || 'REMOTE_CONNECT',
    })
  }

  let order = list
  if (probe && list.length) {
    const probed = await probeRoutes(binding, list, probe, options)
    for (const result of probed) {
      record(result.route, result)
      options.onProbeResult?.(result)
    }
    const reachable = probed.filter((item) => item.ok)
      .sort((a, b) => (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER))
    const reachableRoutes = new Set(reachable.map((item) => item.route))
    order = [
      ...reachable.map((item) => item.route),
      ...list.filter((route) => !reachableRoutes.has(route)),
    ]
  }

  const failures = []
  for (const route of order) {
    try {
      const connection = await openStream(binding, route, { expiresAt: options.expiresAt })
      const probed = evidence.get(`${route.channel}|${route.url}`)
      const latencyMs = probed?.latencyMs ?? null
      record(route, { ok: true, latencyMs })
      options.onOpenSuccess?.(route, latencyMs)
      return { ...connection, route, latencyMs }
    } catch (error) {
      const code = error?.code || 'REMOTE_CONNECT'
      failures.push(code)
      record(route, { ok: false, code })
      options.onOpenFailure?.(route, code)
    }
  }

  const code = pickErrorCode(failures)
  const details = [...evidence.values()]
  throw Object.assign(new Error('现有线路都连不上'), { code, details })
}

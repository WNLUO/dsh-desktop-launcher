/**
 * 文件用途：对远端建立连接与隧道会合的接口占位。
 *
 * 隧道和点对点两条通道复用随包携带的 tailcat 助手，地址由助手现场会合，不写进
 * 绑定串。加密与协议细节交给后续共享包，本轮不建立任何连接、不解密任何载荷。
 * 2026-11-29：填入可注入通道与 WebSocket 会话；会合地址仍由调用方/助手给。
 */

import { randomBytes } from 'node:crypto'
import { normalizeChannel } from './router.js'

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

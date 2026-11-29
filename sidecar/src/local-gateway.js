/**
 * 文件用途：本机回环入口接口占位。
 *
 * 窗口地址只绑 127.0.0.1、一次性、十分钟有效；远端撤销授权后入口和窗口都断。
 * 这里不提供 shell、系统设置、任意文件写入，也不传画面或注入键鼠。
 * 2026-11-29：填入一次性窗口地址、回环监听与到期/撤销关闭。
 */

import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { CONTROL_HOST } from './config.js'
import { getSession } from './transport.js'

const WINDOW_TTL_MS = 10 * 60 * 1000
const TOKEN_BYTES = 24
const WINDOW_PATH = /^\/w\/([A-Za-z0-9_-]+)\/?$/
const gateways = new Map()

function sameToken(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

function reply(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/** @param {{sessionId: string, instanceId: string}} session
 *  @returns {Promise<{url: string, token: string, expiresAt: number}>} */
export async function openGateway(session) {
  const resolved = typeof session === 'string' ? getSession(session) : session
  const sessionId = String(resolved?.sessionId ?? resolved?.id ?? '')
  if (!sessionId) throw new Error('打开窗口入口需要会话号')

  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  const expiresAt = Date.now() + WINDOW_TTL_MS
  const record = {
    token,
    sessionId,
    instanceId: String(resolved?.instanceId ?? ''),
    expiresAt,
    session: resolved,
    server: null,
    timer: null,
  }

  const server = http.createServer((request, response) => {
    const path = new URL(request.url ?? '/', `http://${CONTROL_HOST}`).pathname
    const presented = WINDOW_PATH.exec(path)?.[1]
    if (!presented || !sameToken(presented, record.token)) {
      reply(response, 403, { error: 'invalid_window_token' })
      return
    }
    if (Date.now() >= record.expiresAt) {
      reply(response, 410, { error: 'window_expired' })
      void closeGateway(token)
      return
    }
    if (typeof record.session?.handleRequest !== 'function') {
      reply(response, 502, { error: 'upstream_unavailable' })
      return
    }
    record.session.handleRequest(request, response)
  })

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, CONTROL_HOST)
  })

  record.server = server
  record.timer = setTimeout(() => { void closeGateway(token) }, WINDOW_TTL_MS)
  record.timer.unref?.()
  gateways.set(token, record)
  const { port } = server.address()
  return { url: `http://${CONTROL_HOST}:${port}/w/${token}`, token, expiresAt, sessionId }
}

export async function closeGateway(token) {
  const record = gateways.get(String(token ?? ''))
  if (!record) return false
  gateways.delete(record.token)
  if (record.timer) clearTimeout(record.timer)
  await new Promise((resolve) => record.server.close(() => resolve()))
  return true
}

export async function revokeGatewaysForSession(sessionId) {
  const tokens = [...gateways.values()]
    .filter((record) => record.sessionId === sessionId)
    .map((record) => record.token)
  for (const token of tokens) await closeGateway(token)
  return tokens.length
}

export function listGateways() {
  return [...gateways.values()].map(({ sessionId, instanceId, expiresAt }) => ({
    sessionId, instanceId, expiresAt,
  }))
}

export async function closeAllGateways() {
  const tokens = [...gateways.keys()]
  for (const token of tokens) await closeGateway(token)
}

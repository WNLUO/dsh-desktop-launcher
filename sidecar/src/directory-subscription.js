/**
 * 文件用途：总控应用订阅口接口占位。
 *
 * 用绑定里的实例号和令牌连总控订阅口：先收一份当前快照，之后只在线路变化或
 * 设备掉线时收更新。总控存的是密文，用历史密钥解开，得到远端上报的线路清单和
 * 健康状态，按线路种类映射成通道后合并进候选，表外的排最后。设备不在线就标离线。
 *
 * 这条腿只在启动时、换网时、以及现有线路都连不上时去问，平时不占连接；总控里
 * 没有这台设备就退回现有机制。总控不参与绑定。
 * 2026-11-29：填入 /ws/app 订阅、control 密文解密与按需问询。
 */

import { controlAad, engineFn, open } from './pairing.js'

/** 只有这三种时机才去问总控，平时不占连接。 */
export const SUBSCRIBE_REASONS = Object.freeze(['startup', 'network-change', 'routes-failed'])

export function shouldSubscribe(reason) {
  return SUBSCRIBE_REASONS.includes(String(reason ?? ''))
}

function decodeControlPayload(payload, instanceId, historyKey) {
  const sealed = payload.sealed ?? payload.ciphertext ?? (typeof payload.data === 'string' ? payload.data : '')
  if (!sealed) throw new Error('控制载荷缺少密文')
  const bytes = payload.nonce && payload.tag
    ? Buffer.concat([
      Buffer.from(String(payload.nonce), 'base64'),
      Buffer.from(String(sealed), 'base64'),
      Buffer.from(String(payload.tag), 'base64'),
    ])
    : Buffer.from(String(sealed), 'base64')
  const key = Buffer.from(String(historyKey ?? ''), 'base64url')
  const aadFn = engineFn(['controlAad'], controlAad)
  const plain = open(key, bytes, aadFn(instanceId))
  const parsed = JSON.parse(Buffer.from(plain).toString('utf8'))
  if (!parsed || typeof parsed !== 'object') throw new Error('控制载荷格式不正确')
  return parsed
}

/**
 * @param {string} instanceId 绑定里的实例号
 * @param {string} token 配对加密回包里给的总控令牌
 * @param {(update: object) => void} onUpdate 快照或增量更新回调
 * @param {{baseUrl?: string, historyKey?: string, reason?: string, WebSocket?: Function}} [options]
 * @returns {Promise<{close: () => Promise<void>}|null>}
 */
export async function subscribe(instanceId, token, onUpdate, options = {}) {
  if (!instanceId || !token) throw new Error('订阅总控需要实例号与令牌')
  if (!shouldSubscribe(options.reason ?? 'startup')) return null

  const baseUrl = String(options.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!baseUrl) throw new Error('订阅总控需要总控地址')

  const Socket = options.WebSocket ?? globalThis.WebSocket
  if (typeof Socket !== 'function') throw new Error('当前运行时没有 WebSocket，无法订阅总控')

  const endpoint = `${baseUrl}/ws/app`
  const socket = new Socket(endpoint)
  const pending = []
  let closed = false

  const listen = (event, fn) => {
    socket.addEventListener(event, fn)
    pending.push([event, fn])
  }

  const handleMessage = (event) => {
    if (closed) return
    let message
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return

    const payload = message.payload && typeof message.payload === 'object' ? message.payload : message
    const scope = String(message.scope ?? payload.scope ?? '')
    const type = String(message.type ?? message.event ?? 'update')
    const offline = message.online === false || payload.online === false || type === 'offline'

    let detail = payload
    if (!offline && scope === 'control') {
      try {
        detail = decodeControlPayload(payload, instanceId, options.historyKey)
      } catch {
        return
      }
    }
    const update = {
      type,
      scope,
      instanceId,
      online: offline ? false : detail.online !== false,
      routes: offline || !Array.isArray(detail.routes) ? [] : detail.routes,
      at: Date.now(),
    }
    onUpdate(update)
  }

  const opened = new Promise((resolve, reject) => {
    listen('open', () => {
      socket.send(JSON.stringify({ type: 'auth', instanceId, token }))
      resolve()
    })
    listen('error', () => reject(new Error('总控订阅连接失败')))
    listen('message', handleMessage)
  })

  try {
    await opened
  } catch (error) {
    closed = true
    for (const [event, fn] of pending) socket.removeEventListener?.(event, fn)
    socket.close?.()
    throw error
  }

  const handle = {
    close: async () => {
      if (closed) return
      closed = true
      for (const [event, fn] of pending) socket.removeEventListener?.(event, fn)
      socket.close?.()
    },
  }
  return handle
}

export async function closeSubscription(handle) {
  if (handle && typeof handle.close === 'function') await handle.close()
}

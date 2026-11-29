/**
 * 文件用途：总控（地址目录）应用订阅口。
 *
 * 真实协议：连 `wss://<base>/ws/app?instanceId=…&token=…`，连上后发 `{"type":"watch"}`；
 * 总控回 `{"type":"snapshot"|"update","online":bool,"payload":"<信封 JSON 字符串>"}`。
 * 信封与 App / 宿主逐字节一致：`{v:1,z:0,n:b64url(nonce),c:b64url(密文+tag)}`，
 * AAD 是 `dsh-history-v1|control|<instanceId>`，密钥是配对回包里的实例历史密钥（HK）。
 * payload 解开后是 `{addresses:[{kind,url,name?,transport?}], meta:{…}}`，按通道映射成线路候选。
 *
 * 这条腿只在启动时、换网时、以及现有线路都连不上时去问，平时不占连接；总控里没有这台设备
 * 就退回现有机制。总控不参与绑定。
 * 2026-11-29：填入 /ws/app 订阅、control 密文解密与按需问询。
 * 2026-11-29：按真实协议重写——wss 端点、watch 指令、`dsh-history-v1|control|<instanceId>`
 * 的信封解封；tcp 的 host:port 补 http://；失败带错误码交给调用方诊断，不再静默吞掉。
 */

import { controlAad, open } from './pairing.js'

/** 只有这三种时机才去问总控，平时不占连接。 */
export const SUBSCRIBE_REASONS = Object.freeze(['startup', 'network-change', 'routes-failed'])

export function shouldSubscribe(reason) {
  return SUBSCRIBE_REASONS.includes(String(reason ?? ''))
}

const ENVELOPE_VERSION = 1
const OPEN_TIMEOUT_MS = 10_000

/** 明文地址的 `kind` → 侧车线路通道；缺 kind 按局域网处理（与 App 的老宿主兼容口径一致）。 */
const KIND_CHANNELS = Object.freeze({
  relay: 'relay',
  lan: 'lan',
  // 手填的直连地址（穿透域名 / 公网 IP）在 App 里同样归到 lan 通道，这里保持一致。
  direct: 'lan',
  ipv6: 'ipv6',
  tcp: 'tcp',
  cf: 'cloudflare',
  custom: 'custom',
})

/** https→wss、http→ws；去掉尾部斜杠。总控的 WebSocket 端点挂在同一前缀下。 */
export function controlWsUrl(baseUrl) {
  return String(baseUrl ?? '').trim().replace(/\/+$/, '')
    .replace(/^https:/i, 'wss:')
    .replace(/^http:/i, 'ws:')
}

/** 订阅入口；令牌按真实协议走查询串（总控只在建连时校验一次）。 */
export function subscriptionUrl(baseUrl, instanceId, token) {
  const base = controlWsUrl(baseUrl)
  return `${base}/ws/app?instanceId=${encodeURIComponent(String(instanceId ?? ''))}`
    + `&token=${encodeURIComponent(String(token ?? ''))}`
}

function unb64url(text) {
  const value = String(text ?? '')
  if (value && !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) throw new Error('信封字段不是合法 base64url')
  return Buffer.from(value, 'base64url')
}

/**
 * 解开一封信封，返回 `{addresses, meta}`。
 * v 必须是 1、z 必须是 0（未压缩），n/c 缺一不可；解不开就抛错，绝不拿半截明文当线路。
 */
export function openControlEnvelope(envelope, instanceId, historyKey, openFn = open) {
  const value = typeof envelope === 'string' ? JSON.parse(envelope) : envelope
  if (!value || typeof value !== 'object') throw new Error('控制载荷不是信封对象')
  if (value.v !== ENVELOPE_VERSION) throw new Error(`不支持的控制信封版本：${String(value.v)}`)
  if (value.z !== 0) throw new Error('控制信封只支持未压缩载荷')
  if (typeof value.n !== 'string' || typeof value.c !== 'string') throw new Error('控制信封缺 nonce 或密文')
  const key = Buffer.from(String(historyKey ?? ''), 'base64url')
  if (key.length !== 32) throw new Error('实例历史密钥长度不对')
  const sealed = Buffer.concat([unb64url(value.n), unb64url(value.c)])
  const plaintext = openFn(key, sealed, controlAad(instanceId))
  const parsed = JSON.parse(Buffer.from(plaintext).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('控制载荷明文格式不正确')
  return parsed
}

/**
 * 明文 addresses → 线路候选。tcp 的 `host:port` 补成 `http://host:port` 才能当线路地址用；
 * 其余只认 http(s)，空地址与重复地址丢掉，保持总控给的顺序。
 */
export function routesFromAddresses(addresses) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(addresses) ? addresses : []) {
    if (!item || typeof item !== 'object') continue
    const kind = String(item.kind ?? '').trim().toLowerCase()
    let url = String(item.url ?? '').trim()
    if (!url) continue
    if (kind === 'tcp' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`
    if (!/^https?:\/\//i.test(url)) continue
    url = url.replace(/\/+$/, '')
    if (seen.has(url)) continue
    seen.add(url)
    const route = { url, channel: KIND_CHANNELS[kind] ?? 'lan' }
    if (typeof item.name === 'string' && item.name) route.name = item.name
    if (typeof item.transport === 'string' && item.transport) route.transport = item.transport
    out.push(route)
  }
  return out
}

/** 一条快照/更新消息 → 给调用方的更新对象；不是线路消息就返回 null。 */
function updateOf(message, instanceId, historyKey, openFn) {
  if (!message || typeof message !== 'object') return null
  const type = String(message.type ?? '')
  if (type === 'offline') {
    return { type, instanceId, online: false, routes: [], meta: null, at: Date.now() }
  }
  if (type !== 'snapshot' && type !== 'update') return null

  const online = message.online !== false
  const payload = typeof message.payload === 'string' ? message.payload : ''
  if (!online) return { type, instanceId, online: false, routes: [], meta: null, at: Date.now() }
  if (!payload) return { type, instanceId, online: true, routes: [], meta: null, at: Date.now() }

  const plain = openControlEnvelope(payload, instanceId, historyKey, openFn)
  const addresses = Array.isArray(plain.addresses) ? plain.addresses : []
  return {
    type,
    instanceId,
    online: true,
    routes: routesFromAddresses(addresses),
    addresses,
    meta: plain.meta && typeof plain.meta === 'object' ? plain.meta : null,
    at: Date.now(),
  }
}

/**
 * 订阅这台设备的总控载荷。
 *
 * @param {string} instanceId 绑定里的实例号
 * @param {string} token 配对加密回包里给的总控令牌
 * @param {(update: object) => void} onUpdate 快照或增量更新回调
 * @param {{baseUrl?: string, historyKey?: string, reason?: string, WebSocket?: Function,
 *          onError?: (error: Error) => void, openEnvelope?: Function, timeoutMs?: number}} [options]
 * @returns {Promise<{close: () => Promise<void>}|null>}
 */
export async function subscribe(instanceId, token, onUpdate, options = {}) {
  if (!instanceId || !token) throw new Error('订阅总控需要实例号与令牌')
  if (!shouldSubscribe(options.reason ?? 'startup')) return null

  const baseUrl = String(options.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!baseUrl) throw new Error('订阅总控需要总控地址')

  const Socket = options.WebSocket ?? globalThis.WebSocket
  if (typeof Socket !== 'function') {
    throw Object.assign(new Error('当前运行时没有 WebSocket，无法订阅总控'), { code: 'DIRECTORY_UNAVAILABLE' })
  }
  const openFn = options.openEnvelope ?? open
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : OPEN_TIMEOUT_MS

  const socket = new Socket(subscriptionUrl(baseUrl, instanceId, token))
  const listeners = []
  let closed = false
  let opened = false
  let timer = null

  const listen = (event, fn) => {
    socket.addEventListener(event, fn)
    listeners.push([event, fn])
  }
  const detach = () => {
    if (timer) clearTimeout(timer)
    timer = null
    for (const [event, fn] of listeners) socket.removeEventListener?.(event, fn)
    listeners.length = 0
  }
  const fail = (error) => {
    if (closed) return
    closed = true
    detach()
    try { socket.close?.() } catch { /* 已经断掉的连接不用再关 */ }
    options.onError?.(error)
  }

  const handleMessage = (event) => {
    if (closed) return
    let message
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
    } catch {
      return
    }
    let update
    try {
      update = updateOf(message, instanceId, options.historyKey, openFn)
    } catch (error) {
      // 解不开就明确报给调用方（诊断要看到），但不拆掉订阅：下一条消息可能就好了。
      options.onError?.(error)
      return
    }
    if (update) onUpdate(update)
  }

  const ready = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      fail(Object.assign(new Error('总控订阅连接超时'), { code: 'DIRECTORY_TIMEOUT' }))
      reject(new Error('总控订阅连接超时'))
    }, timeoutMs)
    timer.unref?.()
    listen('open', () => {
      opened = true
      if (timer) clearTimeout(timer)
      timer = null
      try {
        socket.send(JSON.stringify({ type: 'watch' }))
      } catch (error) {
        fail(Object.assign(new Error('总控订阅指令发送失败'), { code: 'DIRECTORY_SEND' }))
        reject(error)
        return
      }
      resolve()
    })
    listen('message', handleMessage)
    listen('error', () => {
      fail(Object.assign(new Error('总控订阅连接失败'), { code: 'DIRECTORY_CONNECT' }))
      reject(new Error('总控订阅连接失败'))
    })
    listen('close', () => {
      const error = Object.assign(new Error(opened ? '总控订阅连接已断开' : '总控订阅连接失败'), {
        code: 'DIRECTORY_CONNECT',
      })
      fail(error)
      reject(error)
    })
  })

  try {
    await ready
  } catch (error) {
    detach()
    try { socket.close?.() } catch { /* ignore */ }
    throw error
  }

  return {
    socket,
    close: async () => {
      if (closed) return
      closed = true
      detach()
      socket.close?.()
    },
  }
}

export async function closeSubscription(handle) {
  if (handle && typeof handle.close === 'function') await handle.close()
}

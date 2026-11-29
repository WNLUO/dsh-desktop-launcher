/**
 * 文件用途：邀请解析与配对接口占位。
 *
 * 远端生成一次性邀请（十分钟、只能用一次），粘进启动器添加。邀请里只有实例号、
 * 名字、票据和当时的线路快照，没有长期凭据。配对走加密通道；成功后远端在加密
 * 回包里额外带总控地址、总控令牌、实例历史密钥，交给 binding store 存本机凭据区。
 * 邀请格式与配对契约都不改；协议实现待抽成共享包，本轮不写。
 * 2026-11-29：填入可用实现；共享包缺失时走内置 AES-256-GCM + HKDF 回退。
 */

import { createRequire } from 'node:module'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const nodeRequire = createRequire(import.meta.url)

const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const AEAD = 'aes-256-gcm'

/** 邀请串在本地的有效窗口：十分钟。 */
export const INVITE_TTL_MS = 10 * 60 * 1000

/** 邀请里绝不允许出现的长期凭据字段。 */
const FORBIDDEN_INVITE_FIELDS = ['directory', 'directoryUrl', 'directoryToken', 'historyKey', 'token']

let engineLoaded = false
let engineCache = null

/**
 * 动态取共享连接引擎。包没装、加载失败都只返回 null，不让侧车起不来。
 * 共享包到位后同一份协议只在一处维护；回退实现就留在本文件里。
 */
export function getRemoteEngine() {
  if (engineLoaded) return engineCache
  engineLoaded = true
  try {
    const loaded = nodeRequire('dsh-remote-engine')
    engineCache = (loaded && typeof loaded === 'object' ? loaded.default ?? loaded : null)
  } catch {
    engineCache = null
  }
  return engineCache
}

/** 按候选名取共享包里的函数，只认函数，避免拿到常量后误调用。 */
export function engineFn(names, fallback = null) {
  const engine = getRemoteEngine()
  if (engine) {
    for (const name of names) {
      if (typeof engine[name] === 'function') return engine[name]
    }
  }
  return fallback
}

/** 共享包函数签名不一致时退回本地，不让整条链断掉。 */
export function callEngine(names, fallback, ...args) {
  const fn = engineFn(names, null)
  if (!fn) return fallback(...args)
  try {
    return fn(...args)
  } catch {
    return fallback(...args)
  }
}

/** 异步版本，用于配对、订阅这类要过网络的共享包入口。 */
export async function callEngineAsync(names, fallback, ...args) {
  const fn = engineFn(names, null)
  if (!fn) return fallback(...args)
  try {
    return await fn(...args)
  } catch {
    return fallback(...args)
  }
}

/* ── 字节级协议：与插件 lib/shared/e2ee.js 逐字节同口径 ─────────────── */

export function hkdf32(ikm, salt, info) {
  return Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), KEY_BYTES))
}

function ticketBytes(ticket) {
  if (Buffer.isBuffer(ticket)) return ticket
  const value = String(ticket ?? '')
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new Error('票据格式不正确')
  return Buffer.from(value, 'base64url')
}

/** pairKey = HKDF-SHA256(票据, 实例号, 'dsh-pair-v2', 32) */
export function derivePairKey(ticket, instanceId) {
  return hkdf32(ticketBytes(ticket), Buffer.from(String(instanceId), 'utf8'), 'dsh-pair-v2')
}

export function pairAad(instanceId) {
  return `pair|v2|${instanceId}`
}

export function controlAad(instanceId) {
  return `control|v1|${instanceId}`
}

/** 封：nonce(12) || 密文 || tag(16)。 */
function localSeal(key, plain, aad) {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv(AEAD, key, nonce, { authTagLength: TAG_BYTES })
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'))
  return Buffer.concat([nonce, cipher.update(Buffer.from(plain)), cipher.final(), cipher.getAuthTag()])
}

/** 解：认证不过直接抛错，绝不返回半截明文。 */
function localOpen(key, sealed, aad) {
  const buf = Buffer.from(sealed)
  if (buf.length < NONCE_BYTES + TAG_BYTES) throw new Error('密文太短')
  const decipher = createDecipheriv(AEAD, key, buf.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES))
  return Buffer.concat([decipher.update(buf.subarray(NONCE_BYTES, buf.length - TAG_BYTES)), decipher.final()])
}

export function seal(key, plain, aad) {
  return callEngine(['seal', 'sealWithKey'], localSeal, key, plain, aad)
}

export function open(key, sealed, aad) {
  return callEngine(['open', 'openSealed'], localOpen, key, sealed, aad)
}

/* ── 邀请与配对 ─────────────────────────────────────────────────────── */

/** 一次性票据按配对码记在进程内；重开侧车会重新领票，不影响正常重配。 */
const usedCodes = new Set()

export function consumeInvitation(invitation) {
  const code = String(invitation?.code ?? '')
  if (!code) throw new Error('邀请缺少配对码')
  if (usedCodes.has(code)) throw new Error('邀请已被使用')
  if (Date.now() >= Number(invitation.expiresAt)) throw new Error('邀请已过期')
  usedCodes.add(code)
}

function decodeInvitation(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) throw new Error('邀请串为空')
  if (trimmed.startsWith('dshpair://')) {
    const data = new URL(trimmed).searchParams.get('data')
    if (!data) throw new Error('邀请串缺少载荷')
    return JSON.parse(data)
  }
  return JSON.parse(trimmed)
}

/** @param {string} text 用户粘贴的邀请串 */
export function parseInvitation(text) {
  const payload = decodeInvitation(text)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('邀请串格式不正确')
  if (payload.type && payload.type !== 'dsh-pair') throw new Error('邀请类型不支持')
  for (const field of FORBIDDEN_INVITE_FIELDS) {
    if (payload[field] !== undefined && payload[field] !== null && payload[field] !== '') {
      throw new Error('邀请串不得包含长期凭据')
    }
  }
  const instanceId = String(payload.instanceId ?? '').trim()
  const code = String(payload.code ?? '').trim()
  const ticket = String(payload.ticket ?? '').trim()
  if (!instanceId || !code || !ticket) throw new Error('邀请串缺少实例号、配对码或票据')

  const now = Date.now()
  const issuedAt = Number.isFinite(payload.issuedAt) ? payload.issuedAt
    : Number.isFinite(payload.createdAt) ? payload.createdAt : now
  const expiresAt = Number.isFinite(payload.expiresAt) ? payload.expiresAt : issuedAt + INVITE_TTL_MS
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('邀请已过期')

  return {
    type: 'dsh-pair',
    instanceId,
    name: String(payload.name ?? '').trim(),
    code,
    ticket,
    routes: Array.isArray(payload.routes) ? payload.routes : [],
    lanUrls: Array.isArray(payload.lanUrls) ? payload.lanUrls : [],
    ipv6Candidates: Array.isArray(payload.ipv6Candidates) ? payload.ipv6Candidates : [],
    relayUrl: typeof payload.relayUrl === 'string' ? payload.relayUrl : '',
    issuedAt,
    expiresAt,
  }
}

function parsePairReply(reply, pairKey, aad, invitation) {
  if (!reply || reply.ok === false) throw new Error('配对被拒绝')
  const sealed = reply.sealed ?? reply.data?.sealed
  if (typeof sealed !== 'string' || !sealed) throw new Error('配对回包缺少密文')
  const plain = Buffer.from(open(pairKey, Buffer.from(sealed, 'base64'), aad)).toString('utf8')
  const payload = JSON.parse(plain)
  const directory = payload.directory
  if (!directory || typeof directory.baseUrl !== 'string' || !directory.baseUrl
    || typeof directory.token !== 'string' || !directory.token
    || typeof directory.historyKey !== 'string' || !directory.historyKey) {
    throw new Error('配对回包缺少总控凭据')
  }
  return {
    instanceId: invitation.instanceId,
    name: String(payload.name ?? invitation.name ?? invitation.instanceId),
    ticket: invitation.ticket,
    routes: Array.isArray(payload.routes) ? payload.routes : invitation.routes,
    directory: {
      baseUrl: directory.baseUrl,
      token: directory.token,
      historyKey: directory.historyKey,
    },
  }
}

/**
 * @param {object} invitation parseInvitation 的结果
 * @param {object} transport 已建立的加密通道，需提供 send(message)
 * @returns {Promise<{instanceId: string, name: string, ticket: string, routes: unknown[],
 *                    directory?: {baseUrl: string, token: string, historyKey: string}}>}
 */
export async function pair(invitation, transport) {
  if (!invitation || !transport || typeof transport.send !== 'function') {
    throw new Error('配对需要已建立的加密通道')
  }
  consumeInvitation(invitation)

  const derive = engineFn(['derivePairKey'], derivePairKey)
  const aadFn = engineFn(['pairAad'], pairAad)
  let pairKey
  let aad
  try {
    pairKey = derive(ticketBytes(invitation.ticket), invitation.instanceId)
    aad = aadFn(invitation.instanceId)
  } catch {
    pairKey = derivePairKey(invitation.ticket, invitation.instanceId)
    aad = pairAad(invitation.instanceId)
  }

  const request = Buffer.from(JSON.stringify({ instanceId: invitation.instanceId, code: invitation.code }), 'utf8')
  const sealed = Buffer.from(seal(pairKey, request, aad)).toString('base64')
  const reply = await callEngineAsync(['pair', 'pairWithTransport'],
    (channel, message) => channel.send(message), transport,
    { method: 'POST', path: '/api/pair', sealed })
  return parsePairReply(reply, pairKey, aad, invitation)
}

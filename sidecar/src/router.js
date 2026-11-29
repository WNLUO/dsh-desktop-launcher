/**
 * 文件用途：线路候选表与选路接口占位。
 *
 * 通道沿用现有那张表，全都要支持；邀请里的线路只是起步候选，连上后远端会回传
 * 当前线路覆盖旧快照。换网和休眠唤醒由网卡监测触发，重建隧道候选并重新探测；
 * 隧道和点对点地址由助手现场会合，不写进绑定串。总控订阅的线路映射成通道后
 * 合并进候选，表外的排最后；总控说设备不在线就直接标离线。
 * 2026-11-29：填入候选归一化、合并排序与失败退避；共享包有排序器时优先用。
 */

import { engineFn } from './pairing.js'

export const CHANNEL_KINDS = Object.freeze([
  'lan',
  'ipv6',
  'relay',
  'tunnel',
  'p2p',
  'tcp',
  'cloudflare',
  'custom',
])

/** 旧数据包里的名字收敛到当前通道名，仍然表内、不排到最后。 */
const CHANNEL_ALIASES = Object.freeze({
  'cloudflare-quick': 'cloudflare',
  'third-party': 'custom',
  'cloudflare-tunnel': 'cloudflare',
  provider: 'custom',
  thirdparty: 'custom',
})

const CHANNEL_PRIORITY = new Map(CHANNEL_KINDS.map((kind, index) => [kind, index]))

const failures = new Map()

export function normalizeChannel(kind) {
  const raw = String(kind ?? '').trim().toLowerCase()
  const canonical = CHANNEL_ALIASES[raw] ?? raw
  return CHANNEL_PRIORITY.has(canonical) ? canonical : 'custom'
}

/** 一路候选：地址去重、通道归一、来源留痕（凭据不进候选）。 */
export function normalizeCandidate(input, source = 'snapshot') {
  const raw = typeof input === 'string' ? { url: input } : input
  if (!raw || typeof raw !== 'object') return null
  const url = String(raw.url ?? raw.address ?? raw.href ?? '').trim().replace(/\/+$/, '')
  if (!url) return null

  let channel = raw.channel ?? raw.kind
  if (!channel) {
    const transport = String(raw.transport ?? '').toLowerCase()
    if (transport === 'tcp' || transport === 'raw-tcp') channel = 'tcp'
    else if (source === 'ipv6' || url.includes('[')) channel = 'ipv6'
    else if (source === 'relay') channel = 'relay'
    else if (/cloudflare/i.test(`${raw.name ?? ''} ${url}`)) channel = 'cloudflare'
    else channel = 'lan'
  }

  return {
    url,
    channel: normalizeChannel(channel),
    name: typeof raw.name === 'string' ? raw.name : '',
    transport: typeof raw.transport === 'string' ? raw.transport : '',
    source,
  }
}

function expand(input, source) {
  if (Array.isArray(input)) return input.map((item) => normalizeCandidate(item, source)).filter(Boolean)
  if (!input || typeof input !== 'object') return []

  const out = []
  if (Array.isArray(input.routes)) out.push(...expand(input.routes, source))
  else {
    const single = normalizeCandidate(input, source)
    if (single) out.push(single)
  }
  if (Array.isArray(input.lanUrls)) out.push(...expand(input.lanUrls, 'lan'))
  if (Array.isArray(input.ipv6Candidates)) out.push(...expand(input.ipv6Candidates, 'ipv6'))
  if (Array.isArray(input.relayUrls)) out.push(...expand(input.relayUrls, 'relay'))
  else if (typeof input.relayUrl === 'string' && input.relayUrl) {
    out.push(normalizeCandidate({ url: input.relayUrl }, 'relay'))
  }
  return out.filter(Boolean)
}

function byPriority(a, b) {
  return (CHANNEL_PRIORITY.get(a.channel) ?? 99) - (CHANNEL_PRIORITY.get(b.channel) ?? 99)
}

/** 把远端快照 / 总控订阅映射成候选，表外线路排最后。 */
export function mergeCandidates(snapshot, discovered) {
  const merged = new Map()
  // 新发现的线路覆盖旧快照：同地址只留一份，来源标成 discovered。
  for (const candidate of [...expand(discovered, 'discovered'), ...expand(snapshot, 'snapshot')]) {
    if (!merged.has(candidate.url)) merged.set(candidate.url, candidate)
  }
  return [...merged.values()].sort(byPriority)
}

function penaltyOf(url) {
  const state = failures.get(url)
  return state ? Math.min(16, 2 ** (state.failures - 1)) : 1
}

/** 失败退避：连续失败按 1s→2s→4s… 冷却，上限 60s，成功一次即清零。 */
export function noteCandidateFailure(url, now = Date.now()) {
  const key = String(url ?? '')
  if (!key) return
  const previous = failures.get(key)
  const count = Math.min(6, (previous?.failures ?? 0) + 1)
  failures.set(key, { failures: count, retryAfter: now + Math.min(60_000, 1000 * 2 ** (count - 1)) })
}

export function noteCandidateSuccess(url) {
  failures.delete(String(url ?? ''))
}

export function resetCandidateBackoff() {
  failures.clear()
}

/** 按策略从候选里挑出要试的线路；不探测、不连接。 */
export function selectCandidates(candidates) {
  const now = Date.now()
  const ready = []
  const cooling = []
  for (const candidate of candidates || []) {
    const state = failures.get(candidate.url)
    if (state && state.retryAfter > now) cooling.push(candidate)
    else ready.push(candidate)
  }
  ready.sort((a, b) => penaltyOf(a.url) - penaltyOf(b.url) || byPriority(a, b))
  cooling.sort(byPriority)
  const ranked = [...ready, ...cooling]

  const order = engineFn(['orderRouteCandidates'], null)
  if (order) {
    try {
      const sorted = order(ranked, '', [], 'launcher')
      if (Array.isArray(sorted) && sorted.length === ranked.length) return sorted
    } catch {
      // 共享包排序器形状不合就沿用本地排序。
    }
  }
  return ranked
}

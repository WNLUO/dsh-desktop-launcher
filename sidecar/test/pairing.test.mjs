/**
 * 文件用途：邀请解析与配对回包的自检；不建 socket、不写盘。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  INVITE_TTL_MS, parseInvitation, pair, derivePairKey, pairAad, seal, open,
} from '../src/pairing.js'

const ticket = Buffer.alloc(32, 7).toString('base64url')

function invite(code, extra = {}) {
  return {
    type: 'dsh-pair',
    version: 1,
    name: '书房电脑',
    instanceId: `inst-${code}`,
    code,
    ticket,
    routes: [{ url: 'http://192.168.1.7:18787', transport: 'http' }],
    ...extra,
  }
}

function envelope(payload) {
  return Buffer.from(payload).toString('base64')
}

test('dshpair 邀请串解出一次性字段，有效期十分钟且不长期留凭据', () => {
  const text = `dshpair://v1?data=${encodeURIComponent(JSON.stringify(invite('parse-1')))}`
  const parsed = parseInvitation(text)
  assert.equal(parsed.instanceId, 'inst-parse-1')
  assert.equal(parsed.name, '书房电脑')
  assert.equal(parsed.ticket, ticket)
  assert.equal(parsed.routes.length, 1)
  assert.ok(parsed.expiresAt - parsed.issuedAt === INVITE_TTL_MS)
  assert.ok(parsed.expiresAt > Date.now())
})

test('过期邀请和带长期凭据的邀请一律拒绝', () => {
  assert.throws(() => parseInvitation(JSON.stringify(invite('expired', { expiresAt: Date.now() - 1 }))), /已过期/)
  assert.throws(
    () => parseInvitation(JSON.stringify(invite('leak', { directory: { baseUrl: 'x', token: 'y', historyKey: 'z' } }))),
    /不得包含长期凭据/,
  )
  assert.throws(() => parseInvitation('{}'), /缺少/)
})

test('AES-256-GCM + HKDF 信封能解，篡改后被拒', () => {
  const key = derivePairKey(ticket, 'inst-crypto')
  const aad = pairAad('inst-crypto')
  const sealed = seal(key, Buffer.from('总控凭据'), aad)
  assert.equal(Buffer.from(open(key, sealed, aad)).toString('utf8'), '总控凭据')
  const broken = Buffer.from(sealed)
  broken[broken.length - 1] ^= 1
  assert.throws(() => open(key, broken, aad))
})

test('配对只在加密回包里取 directory 凭据，请求不带长期凭据', async () => {
  const parsed = parseInvitation(JSON.stringify(invite('pair-1')))
  const key = derivePairKey(parsed.ticket, parsed.instanceId)
  const aad = pairAad(parsed.instanceId)
  let request
  const transport = {
    send: async (message) => {
      request = message
      const reply = {
        instanceId: parsed.instanceId,
        routes: [{ url: 'http://10.0.0.2:18787', channel: 'lan' }],
        directory: { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' },
      }
      return { ok: true, sealed: envelope(Buffer.from(seal(key, Buffer.from(JSON.stringify(reply)), aad))) }
    },
  }
  const bound = await pair(parsed, transport)
  assert.equal(bound.instanceId, parsed.instanceId)
  assert.deepEqual(bound.directory, { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' })
  assert.equal(bound.routes.length, 1)

  const plain = JSON.parse(Buffer.from(open(key, Buffer.from(request.sealed, 'base64'), aad)).toString('utf8'))
  assert.deepEqual(plain, { instanceId: parsed.instanceId, code: 'pair-1' })
  assert.ok(!JSON.stringify(request).includes('dir-token'))
})

test('一张邀请只能用一次；回包缺 directory 就失败', async () => {
  const parsed = parseInvitation(JSON.stringify(invite('pair-once')))
  const key = derivePairKey(parsed.ticket, parsed.instanceId)
  const aad = pairAad(parsed.instanceId)
  const reply = { directory: { baseUrl: 'https://d', token: 't', historyKey: 'k' } }
  const transport = {
    send: async () => ({ ok: true, sealed: envelope(Buffer.from(seal(key, Buffer.from(JSON.stringify(reply)), aad))) }),
  }
  await pair(parsed, transport)
  await assert.rejects(() => pair(parsed, transport), /已被使用/)

  const broken = parseInvitation(JSON.stringify(invite('pair-nodir')))
  const key2 = derivePairKey(broken.ticket, broken.instanceId)
  const aad2 = pairAad(broken.instanceId)
  const badTransport = {
    send: async () => ({ ok: true, sealed: envelope(Buffer.from(seal(key2, Buffer.from(JSON.stringify({ directoryUrl: 'x' })), aad2))) }),
  }
  await assert.rejects(() => pair(broken, badTransport), /缺少总控凭据/)
})

test('HKDF 结果与共享协议的固定口径一致', () => {
  assert.equal(derivePairKey(randomBytes(32).fill(1), 'inst').length, 32)
  assert.equal(pairAad('inst'), 'pair|v2|inst')
})

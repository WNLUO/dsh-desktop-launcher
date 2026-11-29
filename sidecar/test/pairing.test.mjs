/**
 * 文件用途：dshcomputer 邀请解析与共享包配对握手的自检；假配对宿主只监听 127.0.0.1。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { getRemoteEngine, parseInvitation, pair } from '../src/pairing.js'

const PAIR_PATH = '/api/mobile/v1/remote-computers/pair'
const TUNNEL_PATH = '/api/mobile/v1/remote-computers/tunnel'

function invitation(extra = {}) {
  return {
    type: 'dsh-computer',
    version: 1,
    instanceId: 'inst-1',
    name: '书房电脑',
    ticketId: randomBytes(16).toString('base64url'),
    ticket: randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + 10 * 60 * 1000,
    routes: [{ url: 'http://127.0.0.1:1', channel: 'lan' }],
    ...extra,
  }
}

function invitationUrl(invite) {
  return `dshcomputer://v1?data=${Buffer.from(JSON.stringify(invite)).toString('base64url')}`
}

/**
 * 假配对宿主按共享包的票据密钥解请求、密封回包，形状照插件 remote-transport 握手。
 */
async function withPairHost(directory, run) {
  const invite = invitation()
  const engine = getRemoteEngine()
  const keys = engine.pairKeys(invite.ticket, invite.instanceId, invite.ticketId)
  const aadUp = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'up'])
  const aadDown = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'down'])
  const seen = {}
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      try {
        assert.equal(request.url, PAIR_PATH)
        assert.equal(request.headers['x-dsh-instance'], invite.instanceId)
        seen.request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        assert.equal(seen.request.v, 1)
        seen.payload = engine.openJson(keys.up, seen.request.sealed, aadUp)
        const binding = {
          instanceId: invite.instanceId,
          name: invite.name,
          deviceId: seen.payload.deviceId,
          keyId: seen.payload.keyId,
          nonce: seen.payload.nonce,
          credential: 'test-credential',
          createdAt: 123,
          routes: [{ url: `ws://127.0.0.1:1${TUNNEL_PATH}`, channel: 'tunnel' }],
          ...(directory === undefined ? {} : { directory }),
        }
        const body = JSON.stringify({ v: 1, ok: true, sealed: engine.sealJson(keys.down, binding, aadDown) })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(body)
      } catch {
        response.writeHead(400, { 'content-type': 'text/plain' })
        response.end('bad pair request')
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    invite.routes = [{ url: `http://127.0.0.1:${server.address().port}`, channel: 'lan' }]
    return await run(invite, seen)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('dshcomputer 邀请串解出实例、票据与线路，旧 dshpair 串被拒', () => {
  const invite = invitation()
  const parsed = parseInvitation(invitationUrl(invite))
  assert.equal(parsed.type, 'dsh-computer')
  assert.equal(parsed.instanceId, 'inst-1')
  assert.equal(parsed.name, '书房电脑')
  assert.equal(parsed.ticketId, invite.ticketId)
  assert.equal(parsed.ticket, invite.ticket)
  assert.equal(parsed.expiresAt, invite.expiresAt)
  assert.deepEqual(parsed.routes, invite.routes)
  assert.throws(
    () => parseInvitation(`dshpair://v1?data=${encodeURIComponent(JSON.stringify(invite))}`),
    { code: 'REMOTE_INVITATION' },
  )
})

test('票据号、票据、线路数量校验沿用共享包口径，长期凭据不带出', () => {
  assert.throws(() => parseInvitation(invitation({ ticketId: 'too-short' })), { code: 'REMOTE_INVITATION' })
  assert.throws(() => parseInvitation(invitation({ ticket: 'not-a-key' })), { code: 'REMOTE_INVITATION' })
  assert.throws(() => parseInvitation(invitation({ routes: [] })), { code: 'REMOTE_INVITATION' })
  const many = Array.from({ length: 33 }, () => ({ url: 'http://127.0.0.1:1', channel: 'lan' }))
  assert.throws(() => parseInvitation(invitation({ routes: many })), { code: 'REMOTE_INVITATION' })
  const leaked = parseInvitation(invitation({
    directory: { baseUrl: 'https://d', token: 'dir-token', historyKey: 'history-key' },
  }))
  assert.equal(leaked.directory, undefined)
})

test('真实配对握手把回包 directory 解成 binding 凭据，请求不带票据明文', async () => {
  await withPairHost({
    baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key', extra: 'ignored',
  }, async (invite, seen) => {
    const bound = await pair(parseInvitation(invitationUrl(invite)), { name: '启动器侧车', timeoutMs: 3000 })
    assert.equal(bound.instanceId, 'inst-1')
    assert.equal(bound.ticket, invite.ticket)
    assert.equal(bound.credential, 'test-credential')
    assert.equal(bound.keyId, seen.payload.keyId)
    assert.deepEqual(bound.directory, {
      baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key',
    })
    assert.equal(bound.routes[0].channel, 'tunnel')
    assert.equal(seen.payload.name, '启动器侧车')
    const wire = JSON.stringify(seen.request)
    assert.equal(wire.includes(invite.ticket), false)
    assert.equal(wire.includes('dir-token'), false)
  })
})

test('回包 directory 字段不完整时 binding 不带总控凭据', async () => {
  await withPairHost({ baseUrl: 'https://d', token: 't' }, async (invite) => {
    const bound = await pair(parseInvitation(invitationUrl(invite)))
    assert.equal(bound.directory, undefined)
    assert.equal(bound.ticket, invite.ticket)
  })
})

test('共享包缺少配对入口时明确报错，不回退到自造协议', async () => {
  const engine = getRemoteEngine()
  const originalParse = engine.parseInvitation
  const originalPair = engine.pairComputer
  try {
    engine.parseInvitation = undefined
    assert.throws(() => parseInvitation(invitation()), /共享连接引擎不可用/)
    engine.pairComputer = undefined
    await assert.rejects(() => pair(invitation()), /共享连接引擎不可用/)
  } finally {
    engine.parseInvitation = originalParse
    engine.pairComputer = originalPair
  }
})

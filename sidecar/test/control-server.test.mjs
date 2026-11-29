/**
 * 文件用途：侧车控制口五条路由的端到端自检；只监听回环，通道与总控都注入假体。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSidecar } from '../src/index.js'
import { derivePairKey, pairAad, seal } from '../src/pairing.js'
import { closeAllGateways } from '../src/local-gateway.js'

const ticket = Buffer.alloc(32, 11).toString('base64url')

function fakeTransport() {
  const sessions = new Map()
  let count = 0
  return {
    sessions,
    async connect(candidate, credentials) {
      const sessionId = `fake-${++count}`
      const instanceId = credentials.instanceId
      const pairKey = derivePairKey(ticket, instanceId)
      const aad = pairAad(instanceId)
      sessions.set(sessionId, {
        sessionId,
        instanceId,
        url: candidate.url,
        channel: candidate.channel,
        send: async (message) => {
          assert.equal(message.path, '/api/pair')
          const reply = {
            directory: { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' },
            routes: [{ url: 'http://10.0.0.2:18787', channel: 'relay' }],
          }
          return {
            ok: true,
            sealed: Buffer.from(seal(pairKey, Buffer.from(JSON.stringify(reply)), aad)).toString('base64'),
          }
        },
        handleRequest(request, response) {
          response.writeHead(200, { 'content-type': 'text/plain' })
          response.end('from-upstream')
        },
        close: async () => {},
      })
      return { sessionId }
    },
    getSession: (id) => sessions.get(id) ?? null,
    async disconnect(id) {
      sessions.delete(id)
      return true
    },
    async revokeSessionsForInstance(instanceId) {
      for (const [id, session] of sessions) {
        if (session.instanceId === instanceId) sessions.delete(id)
      }
      return []
    },
  }
}

function fakeDirectory() {
  let callback = null
  const handle = { closed: false, close: async () => { handle.closed = true } }
  return {
    handle,
    async subscribe(instanceId, token, onUpdate, options) {
      callback = onUpdate
      return handle
    },
    async closeSubscription(current) {
      await current.close()
    },
    emit(update) {
      callback?.(update)
    },
  }
}

function invite(code) {
  return {
    type: 'dsh-pair',
    version: 1,
    name: '书房电脑',
    instanceId: `inst-${code}`,
    code,
    ticket,
    routes: [{ url: 'http://192.168.1.7:18787', transport: 'http' }],
    lanUrls: ['http://192.168.1.8:18787'],
  }
}

async function post(port, route, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function withSidecar(fn, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-launcher-control-'))
  const transport = fakeTransport()
  const directory = fakeDirectory()
  const sidecar = await startSidecar({ dir, transport, directory, ...extra })
  try {
    await fn({ sidecar, port: sidecar.port, transport, directory, dir })
  } finally {
    await sidecar.close()
    await closeAllGateways()
    await rm(dir, { recursive: true, force: true })
  }
}

test('绑定 → 配对 → 选路 → 回环窗口 → 总控订阅 → 离线 → 撤销全链', async () => {
  await withSidecar(async ({ port, directory }) => {
    const added = await post(port, 'device.add', { invitation: JSON.stringify(invite('chain-1')) })
    assert.equal(added.status, 200)
    assert.deepEqual(added.body.device, { instanceId: 'inst-chain-1', name: '书房电脑', status: 'ready' })

    const listed = await post(port, 'device.list', {})
    assert.equal(listed.body.devices.length, 1)
    assert.equal(listed.body.devices[0].windowUrl, '')
    assert.ok(listed.body.devices[0].routes.length >= 1)
    assert.ok(!JSON.stringify(listed.body).includes('dir-token'))

    const opened = await post(port, 'device.open', { instanceId: 'inst-chain-1' })
    assert.equal(opened.status, 200)
    const url = opened.body.url
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/w\/[A-Za-z0-9_-]+$/)
    assert.ok(!('token' in opened.body))
    assert.ok(!JSON.stringify(opened.body).includes('history-key'))

    const window = await fetch(url)
    assert.equal(window.status, 200)
    assert.equal(await window.text(), 'from-upstream')

    const status = await post(port, 'route.status', {})
    assert.equal(status.body.devices[0].status, 'connected')
    assert.deepEqual(status.body.subscriptions, ['inst-chain-1'])

    directory.emit({ online: false, routes: [] })
    const offline = await post(port, 'route.status', {})
    assert.equal(offline.body.devices[0].status, 'offline')
    await assert.rejects(() => fetch(url))

    const removed = await post(port, 'device.remove', { instanceId: 'inst-chain-1' })
    assert.deepEqual(removed.body, { ok: true })
    assert.deepEqual((await post(port, 'device.list', {})).body.devices, [])
  })
})

test('控制口只接受本机令牌（设置了才校验）与合法路由', async () => {
  await withSidecar(async ({ port }) => {
    const denied = await post(port, 'device.list', {})
    assert.equal(denied.status, 401)
    assert.equal(denied.body.error, 'unauthorized')

    const allowed = await post(port, 'device.list', {}, { 'x-dsh-control-token': 'local-secret' })
    assert.equal(allowed.status, 200)
    assert.deepEqual(allowed.body.devices, [])

    const response = await fetch(`http://127.0.0.1:${port}/nope`, {
      method: 'POST',
      headers: { 'x-dsh-control-token': 'local-secret', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error, 'unknown_route')
  }, { token: 'local-secret' })
})

test('坏邀请、离线设备与未知设备都给明确错误码', async () => {
  await withSidecar(async ({ port, directory }) => {
    const badInvite = await post(port, 'device.add', {
      invitation: JSON.stringify({ ...invite('bad-1'), token: 'long-lived-token' }),
    })
    assert.equal(badInvite.status, 400)
    assert.equal(badInvite.body.error, 'invalid_invitation')

    const missing = await post(port, 'device.open', { instanceId: 'inst-nope' })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error, 'device_not_found')

    await post(port, 'device.add', { invitation: JSON.stringify(invite('offline-1')) })
    await post(port, 'device.open', { instanceId: 'inst-offline-1' })
    directory.emit({ online: false, routes: [] })
    const blocked = await post(port, 'device.open', { instanceId: 'inst-offline-1' })
    assert.equal(blocked.status, 400)
    assert.equal(blocked.body.error, 'device_offline')
  })
})

test('侧车返回系统分配的回环端口，并给出引擎来源', async () => {
  await withSidecar(async ({ sidecar }) => {
    assert.equal(sidecar.address.address, '127.0.0.1')
    assert.ok(sidecar.address.port > 0)
    assert.ok(['shared', 'fallback'].includes(sidecar.engine))
  })
})

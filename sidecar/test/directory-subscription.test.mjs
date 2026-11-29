/**
 * 文件用途：总控订阅自检；用假 WebSocket，只在本机内存里跑，不连真实总控。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { subscribe, closeSubscription, shouldSubscribe } from '../src/directory-subscription.js'
import { controlAad, seal } from '../src/pairing.js'

class FakeSocket {
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.sent = []
    this.closed = false
    FakeSocket.last = this
    queueMicrotask(() => this.emit('open'))
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type, data) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data })
  }

  send(text) {
    this.sent.push(text)
  }

  close() {
    this.closed = true
  }
}

function sealedControl(key, instanceId, payload) {
  return Buffer.from(seal(Buffer.from(key, 'base64url'), Buffer.from(JSON.stringify(payload)), controlAad(instanceId))).toString('base64')
}

test('只在启动、换网、线路都连不上时问总控', async () => {
  assert.equal(shouldSubscribe('startup'), true)
  assert.equal(shouldSubscribe('network-change'), true)
  assert.equal(shouldSubscribe('routes-failed'), true)
  assert.equal(shouldSubscribe('idle'), false)
  assert.equal(await subscribe('inst-1', 'token', () => {}, {
    reason: 'idle', baseUrl: 'https://dir.example', WebSocket: FakeSocket,
  }), null)
})

test('令牌不用查询串传递；control 密文解开后给出线路清单', async () => {
  const key = Buffer.alloc(32, 3).toString('base64url')
  const updates = []
  const handle = await subscribe('inst-1', 'dir-token', (update) => updates.push(update), {
    baseUrl: 'https://dir.example/', historyKey: key, WebSocket: FakeSocket,
  })
  const socket = FakeSocket.last
  assert.equal(socket.url, 'https://dir.example/ws/app')
  assert.ok(!socket.url.includes('dir-token'))
  assert.deepEqual(JSON.parse(socket.sent[0]), { type: 'auth', instanceId: 'inst-1', token: 'dir-token' })

  const routes = [{ url: 'http://192.168.1.7:18787', channel: 'lan' }]
  socket.emit('message', JSON.stringify({
    type: 'snapshot',
    scope: 'control',
    sealed: sealedControl(key, 'inst-1', { online: true, routes }),
  }))
  assert.equal(updates.length, 1)
  assert.equal(updates[0].type, 'snapshot')
  assert.equal(updates[0].online, true)
  assert.deepEqual(updates[0].routes, routes)

  await closeSubscription(handle)
  assert.equal(socket.closed, true)
})

test('总控说离线就直接标离线，密钥不对时不把乱文当线路', async () => {
  const key = Buffer.alloc(32, 4).toString('base64url')
  const updates = []
  const handle = await subscribe('inst-2', 'dir-token', (update) => updates.push(update), {
    baseUrl: 'https://dir.example', historyKey: key, WebSocket: FakeSocket,
  })
  const socket = FakeSocket.last
  socket.emit('message', JSON.stringify({
    type: 'update', scope: 'control',
    sealed: sealedControl(Buffer.alloc(32, 9).toString('base64url'), 'inst-2', { online: true, routes: [] }),
  }))
  assert.equal(updates.length, 0)

  socket.emit('message', JSON.stringify({ type: 'update', online: false }))
  assert.equal(updates.length, 1)
  assert.equal(updates[0].online, false)
  assert.deepEqual(updates[0].routes, [])
  await closeSubscription(handle)
})

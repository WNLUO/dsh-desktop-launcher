/**
 * 文件用途：总控订阅自检；用假 WebSocket，只在本机内存里跑，不连真实总控。
 * 协议按真实口径：wss://<base>/ws/app?instanceId=…&token=…、先发 watch、
 * 信封 {v:1,z:0,n,c} 与 AAD `dsh-history-v1|control|<instanceId>`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  subscribe, closeSubscription, shouldSubscribe, subscriptionUrl, controlWsUrl,
  routesFromAddresses, openControlEnvelope,
} from '../src/directory-subscription.js'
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

/** 按宿主 / App 的信封口径封一份 control 载荷：{v:1,z:0,n,c}。 */
function envelope(key, instanceId, plain) {
  const sealed = Buffer.from(seal(Buffer.from(key, 'base64url'), Buffer.from(JSON.stringify(plain)), controlAad(instanceId)))
  return JSON.stringify({
    v: 1,
    z: 0,
    n: sealed.subarray(0, 12).toString('base64url'),
    c: sealed.subarray(12).toString('base64url'),
  })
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

test('端点按真实协议拼：wss + 查询串带实例号与令牌，连上先发 watch', async () => {
  assert.equal(controlWsUrl('https://dir.example/'), 'wss://dir.example')
  assert.equal(
    subscriptionUrl('https://dir.example/', 'inst 1', 'a+b'),
    'wss://dir.example/ws/app?instanceId=inst%201&token=a%2Bb',
  )
  assert.equal(
    subscriptionUrl('http://127.0.0.1:8787/', 'inst-1', 't'),
    'ws://127.0.0.1:8787/ws/app?instanceId=inst-1&token=t',
  )

  const key = Buffer.alloc(32, 3).toString('base64url')
  const handle = await subscribe('inst-1', 'dir-token', () => {}, {
    baseUrl: 'https://dir.example/', historyKey: key, WebSocket: FakeSocket,
  })
  const socket = FakeSocket.last
  assert.equal(socket.url, 'wss://dir.example/ws/app?instanceId=inst-1&token=dir-token')
  assert.deepEqual(JSON.parse(socket.sent[0]), { type: 'watch' })
  await closeSubscription(handle)
  assert.equal(socket.closed, true)
})

test('control 密文按 dsh-history-v1|control|<实例号> 解开，addresses 映射成线路候选', async () => {
  const key = Buffer.alloc(32, 4).toString('base64url')
  const updates = []
  const handle = await subscribe('inst-1', 'dir-token', (update) => updates.push(update), {
    baseUrl: 'https://dir.example', historyKey: key, WebSocket: FakeSocket,
  })
  const socket = FakeSocket.last
  const addresses = [
    { kind: 'lan', url: 'http://192.168.1.7:18787/' },
    { kind: 'ipv6', url: 'http://[240e::1]:18787' },
    { kind: 'tcp', url: '192.168.1.8:18787' },
    { kind: 'relay', url: 'https://relay.example' },
    { kind: 'cf', url: 'https://cf.example' },
    { kind: 'direct', url: 'https://home.example' },
    { kind: 'custom', url: 'https://zero.example', name: 'ZeroNews', transport: 'http' },
  ]
  socket.emit('message', JSON.stringify({
    type: 'snapshot',
    online: true,
    payload: envelope(key, 'inst-1', { addresses, meta: { connectedRelay: 'https://relay.example', relayConnected: true, at: 1 } }),
  }))
  assert.equal(updates.length, 1)
  assert.equal(updates[0].type, 'snapshot')
  assert.equal(updates[0].online, true)
  assert.equal(updates[0].addresses.length, addresses.length)
  assert.deepEqual(updates[0].routes.map((route) => [route.url, route.channel]), [
    ['http://192.168.1.7:18787', 'lan'],
    ['http://[240e::1]:18787', 'ipv6'],
    ['http://192.168.1.8:18787', 'tcp'],
    ['https://relay.example', 'relay'],
    ['https://cf.example', 'cloudflare'],
    ['https://home.example', 'lan'],
    ['https://zero.example', 'custom'],
  ])
  assert.equal(updates[0].routes[6].name, 'ZeroNews')
  assert.equal(updates[0].routes[6].transport, 'http')
  assert.equal(updates[0].meta.relayConnected, true)
  await closeSubscription(handle)
})

test('总控说离线就直接标离线；密钥不对时把解封失败交给 onError，不把乱文当线路', async () => {
  const key = Buffer.alloc(32, 5).toString('base64url')
  const updates = []
  const errors = []
  const handle = await subscribe('inst-2', 'dir-token', (update) => updates.push(update), {
    baseUrl: 'https://dir.example', historyKey: key, WebSocket: FakeSocket,
    onError: (error) => errors.push(error),
  })
  const socket = FakeSocket.last

  socket.emit('message', JSON.stringify({
    type: 'update',
    online: true,
    payload: envelope(Buffer.alloc(32, 9).toString('base64url'), 'inst-2', { addresses: [] }),
  }))
  assert.equal(updates.length, 0)
  assert.equal(errors.length, 1)

  socket.emit('message', JSON.stringify({ type: 'update', online: false }))
  assert.equal(updates.length, 1)
  assert.equal(updates[0].online, false)
  assert.deepEqual(updates[0].routes, [])

  socket.emit('message', JSON.stringify({ type: 'offline' }))
  assert.equal(updates.length, 2)
  assert.equal(updates[1].online, false)
  await closeSubscription(handle)
})

test('信封版本 / 压缩标记 / 密钥长度不对都明确报错', () => {
  const key = Buffer.alloc(32, 6).toString('base64url')
  const good = {
    v: 1,
    z: 0,
    n: Buffer.alloc(12, 1).toString('base64url'),
    c: Buffer.alloc(20, 2).toString('base64url'),
  }
  assert.throws(() => openControlEnvelope({ ...good, v: 2 }, 'inst-1', key), /信封版本/)
  assert.throws(() => openControlEnvelope({ ...good, z: 1 }, 'inst-1', key), /未压缩/)
  assert.throws(() => openControlEnvelope({ v: 1, z: 0 }, 'inst-1', key), /缺 nonce/)
  assert.throws(() => openControlEnvelope(good, 'inst-1', 'short'), /密钥长度/)
  assert.deepEqual(routesFromAddresses([{ kind: 'lan', url: '' }]), [])
  assert.deepEqual(routesFromAddresses([{ kind: 'tcp', url: 'ws://x' }]), [])
})

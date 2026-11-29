/**
 * 文件用途：本机会话通道与共享包远端连接能力的自检；假服务只监听 127.0.0.1。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { getRemoteEngine } from '../src/pairing.js'
import {
  connect, getSession, listSessions, disconnect, revokeSessionsForInstance,
  openRemoteStream, probeRemote, callRemoteControl,
  probeRoutes, openFirstRemoteStream, pickErrorCode,
} from '../src/transport.js'

test('注入通道能建会话、收发消息并断开', async () => {
  let closed = false
  const channel = {
    send: async (message) => ({ echo: message.method }),
    close: async () => { closed = true },
  }
  const { sessionId } = await connect(
    { url: 'http://127.0.0.1:18787', channel: 'lan' },
    { instanceId: 'inst-1', channel },
  )
  const session = getSession(sessionId)
  assert.equal(session.instanceId, 'inst-1')
  assert.equal(session.channel, 'lan')
  assert.deepEqual(await session.send({ method: 'ping' }), { echo: 'ping' })
  assert.equal(listSessions().some((item) => item.sessionId === sessionId), true)
  assert.equal(await disconnect(sessionId), true)
  assert.equal(closed, true)
  assert.equal(await disconnect(sessionId), false)
})

test('撤销一个设备的所有会话', async () => {
  const make = (id) => ({ send: async () => ({}), close: async () => {} })
  const a = await connect({ url: 'http://127.0.0.1:1' }, { instanceId: 'inst-a', channel: make() })
  const b = await connect({ url: 'http://127.0.0.1:2' }, { instanceId: 'inst-a', channel: make() })
  const c = await connect({ url: 'http://127.0.0.1:3' }, { instanceId: 'inst-b', channel: make() })
  const revoked = await revokeSessionsForInstance('inst-a')
  assert.deepEqual(revoked.sort(), [a.sessionId, b.sessionId].sort())
  assert.ok(getSession(c.sessionId))
  await disconnect(c.sessionId)
})

test('没有地址就没有会话', async () => {
  await assert.rejects(() => connect({ url: '' }, {}), /缺少地址/)
})

test('http 线路用内置通道收发，回环窗口请求能转发到远端', async () => {
  const upstream = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      if (request.url === '/api/pair') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: true, from: 'upstream' }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(`proxied:${request.url}`)
    })
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const { port } = upstream.address()
  try {
    const { sessionId } = await connect({ url: `http://127.0.0.1:${port}`, channel: 'lan' }, { instanceId: 'inst-http' })
    const session = getSession(sessionId)
    assert.deepEqual(await session.send({ method: 'POST', path: '/api/pair', sealed: 'x' }), {
      ok: true, from: 'upstream',
    })

    const gateway = http.createServer((request, response) => session.handleRequest(request, response))
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    try {
      const response = await fetch(`http://127.0.0.1:${gateway.address().port}/page`)
      assert.equal(await response.text(), 'proxied:/page')
    } finally {
      gateway.close()
      await once(gateway, 'close')
    }
    await disconnect(sessionId)
  } finally {
    upstream.close()
    await once(upstream, 'close')
  }
})

test('远端连接能力委托共享包，参数与返回值原样透传', async () => {
  const engine = getRemoteEngine()
  const original = {
    openRemoteStream: engine.openRemoteStream,
    probeRemote: engine.probeRemote,
    callRemoteControl: engine.callRemoteControl,
  }
  const calls = []
  try {
    engine.openRemoteStream = (...args) => { calls.push(['open', ...args]); return 'stream' }
    engine.probeRemote = async (...args) => { calls.push(['probe', ...args]); return 12 }
    engine.callRemoteControl = async (...args) => { calls.push(['control', ...args]); return { ok: true } }
    const binding = { instanceId: 'inst-1' }
    const route = { url: 'http://127.0.0.1:1', channel: 'lan' }
    const options = { timeoutMs: 123 }
    assert.equal(openRemoteStream(binding, route, options), 'stream')
    assert.equal(await probeRemote(binding, route, options), 12)
    assert.deepEqual(await callRemoteControl(binding, route, { ping: 1 }, options), { ok: true })
    assert.deepEqual(calls, [
      ['open', binding, route, options],
      ['probe', binding, route, options],
      ['control', binding, route, { ping: 1 }, options],
    ])
  } finally {
    Object.assign(engine, original)
  }
})

test('坏 binding 交给共享包握手校验，侧车不再自造判定', async () => {
  await assert.rejects(
    () => openRemoteStream({}, { url: 'http://127.0.0.1:1', channel: 'lan' }),
    { code: 'REMOTE_AUTH' },
  )
})

test('共享包缺少远端入口时明确报错', async () => {
  const engine = getRemoteEngine()
  const original = engine.openRemoteStream
  try {
    engine.openRemoteStream = undefined
    assert.throws(() => openRemoteStream({}, {}), /共享连接引擎不可用/)
  } finally {
    engine.openRemoteStream = original
  }
})


test('逐条探测不抛：失败的带错误码，成功的带时延，顺序与候选一致', async () => {
  const routes = [
    { url: 'http://a', channel: 'lan' },
    { url: 'http://b', channel: 'ipv6' },
    { url: 'http://c', channel: 'relay' },
  ]
  const probe = async (_binding, route) => {
    if (route.url === 'http://b') throw Object.assign(new Error('dead'), { code: 'REMOTE_TIMEOUT' })
    return route.url === 'http://c' ? 42 : 7
  }
  const probed = await probeRoutes({ instanceId: 'i' }, routes, probe)
  assert.deepEqual(probed.map((item) => [item.route.url, item.ok, item.latencyMs, item.code]), [
    ['http://a', true, 7, null],
    ['http://b', false, null, 'REMOTE_TIMEOUT'],
    ['http://c', true, 42, null],
  ])
  await assert.rejects(() => probeRoutes({}, routes, null), /缺少 probeRemote/)
})

test('多线路全失败时挑最有信息量的错误码', () => {
  assert.equal(pickErrorCode([]), 'REMOTE_CONNECT')
  assert.equal(pickErrorCode(['REMOTE_TIMEOUT']), 'REMOTE_TIMEOUT')
  assert.equal(pickErrorCode(['REMOTE_TIMEOUT', 'REMOTE_CONNECT']), 'REMOTE_CONNECT')
  assert.equal(pickErrorCode(['REMOTE_TIMEOUT', 'REMOTE_AUTH']), 'REMOTE_AUTH')
  assert.equal(pickErrorCode(['REMOTE_CONNECT', 'REMOTE_INTERCEPTED']), 'REMOTE_INTERCEPTED')
})

test('按顺序开流：第一条不通换下一条，证据记下每条的错误码', async () => {
  const calls = []
  const openStream = async (_binding, route) => {
    calls.push(route.url)
    if (route.url === 'http://a') throw Object.assign(new Error('dead'), { code: 'REMOTE_TIMEOUT' })
    return { stream: { destroy() {} }, host: { port: 1, token: 't' } }
  }
  const result = await openFirstRemoteStream({ instanceId: 'i' }, [
    { url: 'http://a', channel: 'lan' },
    { url: 'http://b', channel: 'tunnel' },
  ], { openStream, probe: null })
  assert.equal(result.route.url, 'http://b')
  assert.deepEqual(calls, ['http://a', 'http://b'])

  const failing = async (_binding, route) => {
    throw Object.assign(new Error('dead'), { code: route.channel === 'lan' ? 'REMOTE_TIMEOUT' : 'REMOTE_AUTH' })
  }
  await assert.rejects(
    () => openFirstRemoteStream({ instanceId: 'i' }, [
      { url: 'http://a', channel: 'lan' },
      { url: 'http://c', channel: 'relay' },
    ], { openStream: failing, probe: null }),
    (error) => {
      assert.equal(error.code, 'REMOTE_AUTH')
      assert.deepEqual(error.details.map((item) => [item.url, item.channel, item.code]), [
        ['http://a', 'lan', 'REMOTE_TIMEOUT'],
        ['http://c', 'relay', 'REMOTE_AUTH'],
      ])
      return true
    },
  )
})

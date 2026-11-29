/**
 * 文件用途：本机回环入口自检；委托共享 createLocalGateway，真入口用假远端网页服务供内容。
 * 不联网、不建真实加密握手；假流就是到本机假网页服务的明文 socket。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import {
  openGateway, closeGateway, revokeGatewaysForSession, closeAllGateways, listGateways,
} from '../src/local-gateway.js'

async function withFakeWeb(run) {
  const token = 'remote-token'
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === token) {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'remote_sid=abc; Path=/' })
      res.end('authenticated')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body>from-remote-web</body></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const connect = async () => ({ stream: net.connect(port, '127.0.0.1'), host: { port, token } })
  try {
    await run({ connect })
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** 原生 HTTP 客户端：fetch 会强制 sec-fetch-mode=cors，过不了共享入口的同源校验。 */
function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: () => Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
  })
}

async function visit(url) {
  const first = await rawGet(url, { 'sec-fetch-mode': 'navigate' })
  assert.equal(first.status, 303)
  const cookie = String(first.headers['set-cookie']?.[0] ?? '').split(';')[0]
  assert.ok(cookie)
  return rawGet(new URL('/', url).href, { cookie })
}

test('openGateway 委托注入的 factory，入口由共享网关给出', async () => {
  const seen = []
  const factory = (options) => {
    seen.push(options)
    return {
      start: async () => ({ url: 'http://127.0.0.1:9/__dsh_remote_open?ticket=one', expiresAt: options.expiresAt }),
      close: async () => seen.push('closed'),
    }
  }
  const gateway = openGateway({ instanceId: 'inst-fake', sessionId: 's-fake', connect: async () => ({}) }, factory)
  const started = await gateway.start()
  assert.equal(started.url, 'http://127.0.0.1:9/__dsh_remote_open?ticket=one')
  assert.equal(seen[0].instanceId, 'inst-fake')
  assert.deepEqual(listGateways(), [{ instanceId: 'inst-fake', sessionId: 's-fake' }])
  assert.equal(await closeGateway('inst-fake'), true)
  assert.equal(seen.at(-1), 'closed')
  assert.deepEqual(listGateways(), [])
})

test('真入口 303 设 cookie 后转到远端网页，不是 {"ok":false}', async () => {
  await withFakeWeb(async ({ connect }) => {
    const gateway = openGateway({ instanceId: 'inst-web', sessionId: 's-web', connect })
    const { url } = await gateway.start()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/__dsh_remote_open\?ticket=[A-Za-z0-9_-]+$/)
    try {
      const response = await visit(url)
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.match(text, /from-remote-web/)
      assert.ok(!text.includes('"ok":false'))
    } finally {
      await closeGateway('inst-web')
    }
    await assert.rejects(() => fetch(new URL('/', url)))
  })
})

test('撤销会话与进程退出都会关掉网关', async () => {
  const factory = () => ({ start: async () => ({ url: '', expiresAt: 0 }), close: async () => {} })
  openGateway({ instanceId: 'inst-a', sessionId: 's-a', connect: async () => ({}) }, factory)
  openGateway({ instanceId: 'inst-b', sessionId: 's-b', connect: async () => ({}) }, factory)
  assert.equal(listGateways().length, 2)
  assert.equal(await revokeGatewaysForSession('s-a'), 1)
  assert.deepEqual(listGateways(), [{ instanceId: 'inst-b', sessionId: 's-b' }])
  await closeAllGateways()
  assert.deepEqual(listGateways(), [])
})

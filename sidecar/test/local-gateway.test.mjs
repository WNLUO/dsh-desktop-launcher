/**
 * 文件用途：本机一次性回环入口自检；只监听 127.0.0.1，端口交给系统分配。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { openGateway, closeGateway, revokeGatewaysForSession, closeAllGateways } from '../src/local-gateway.js'

function session(id) {
  return {
    sessionId: id,
    instanceId: 'inst-1',
    handleRequest(request, response) {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('from-upstream')
    },
  }
}

test('窗口地址一次性、十分钟有效、只绑回环', async () => {
  const entry = await openGateway(session('sess-a'))
  try {
    assert.match(entry.url, /^http:\/\/127\.0\.0\.1:\d+\/w\/[A-Za-z0-9_-]+$/)
    assert.ok(entry.expiresAt - Date.now() > 9 * 60 * 1000)
    const ok = await fetch(entry.url)
    assert.equal(ok.status, 200)
    assert.equal(await ok.text(), 'from-upstream')

    const wrong = await fetch(entry.url.replace(/\/w\/.*/, '/w/not-the-token'))
    assert.equal(wrong.status, 403)
    assert.deepEqual(await wrong.json(), { error: 'invalid_window_token' })
  } finally {
    await closeGateway(entry.token)
  }
})

test('到期后入口返回 410 并关闭', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const entry = await openGateway(session('sess-b'))
  t.mock.timers.setTime(Date.now() + 11 * 60 * 1000)
  const response = await fetch(entry.url)
  assert.equal(response.status, 410)
  assert.deepEqual(await response.json(), { error: 'window_expired' })
  await closeGateway(entry.token)
})

test('远端撤销授权时，会话的入口一起关掉', async () => {
  const entry = await openGateway(session('sess-c'))
  assert.equal(await revokeGatewaysForSession('sess-c'), 1)
  await assert.rejects(() => fetch(entry.url))
  await closeAllGateways()
})

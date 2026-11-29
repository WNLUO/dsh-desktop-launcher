/**
 * 文件用途：侧车控制口七条路由的端到端自检；只监听回环，真实握手打到本地假配对宿主。
 * 更新路由用假清单/假下载/假验签，不联网、不落盘。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSidecar } from '../src/index.js'
import { UPDATE_ROUTES } from '../src/control-server.js'
import { getRemoteEngine } from '../src/pairing.js'
import { closeAllGateways } from '../src/local-gateway.js'

const engine = getRemoteEngine()
if (!engine) throw new Error('共享连接引擎不可用，无法跑控制口自检')
const { PAIR_PATH, TUNNEL_PATH, pairKeys, sealJson, openJson } = engine

function makeInvite() {
  return {
    type: 'dsh-computer', version: 1, instanceId: `inst-${crypto.randomBytes(4).toString('hex')}`, name: '书房电脑',
    ticketId: crypto.randomBytes(16).toString('base64url'),
    ticket: crypto.randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + 10 * 60 * 1000,
    routes: [],
  }
}

/** 只监听回环的假配对宿主：按票据密钥解请求，密封回包带总控凭据。 */
async function withPairHost(run) {
  const invite = makeInvite()
  const aadUp = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'up'])
  const aadDown = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'down'])
  const keys = pairKeys(invite.ticket, invite.instanceId, invite.ticketId)
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        assert.equal(req.url, PAIR_PATH)
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const payload = openJson(keys.up, request.sealed, aadUp)
        const binding = {
          instanceId: invite.instanceId, name: invite.name,
          deviceId: payload.deviceId, keyId: payload.keyId, nonce: payload.nonce,
          credential: 'test-credential', deviceKey: payload.deviceKey, createdAt: Date.now(),
          routes: [{ url: `http://127.0.0.1:1${TUNNEL_PATH}`, channel: 'tunnel' }],
          directory: { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' },
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ v: 1, ok: true, sealed: sealJson(keys.down, binding, aadDown) }))
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('bad pair request')
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  invite.routes = [{ url: `http://127.0.0.1:${server.address().port}`, channel: 'lan' }]
  try {
    return await run(invite)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** 邀请串是 dshcomputer://v1?data=<base64url>，长期凭据绝不进串。 */
function inviteText(invite, extra = {}) {
  const payload = { ...invite, ...extra }
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `dshcomputer://v1?data=${data}`
}

function fakeTransport() {
  const sessions = new Map()
  let count = 0
  return {
    sessions,
    async connect(candidate, credentials) {
      const sessionId = `fake-${++count}`
      sessions.set(sessionId, {
        sessionId,
        instanceId: credentials.instanceId,
        url: candidate.url,
        channel: candidate.channel,
        handleRequest(request, response) {
          response.writeHead(200, { 'content-type': 'text/plain' })
          response.end('from-upstream')
        },
        close: async () => {},
      })
      return { sessionId }
    },
    getSession: (id) => sessions.get(id) ?? null,
    async disconnect(id) { sessions.delete(id); return true },
    async revokeSessionsForInstance(instanceId) {
      for (const [id, session] of sessions) if (session.instanceId === instanceId) sessions.delete(id)
      return []
    },
  }
}

function fakeDirectory() {
  let callback = null
  const handle = { closed: false, close: async () => { handle.closed = true } }
  return {
    handle,
    async subscribe(instanceId, token, onUpdate) { callback = onUpdate; return handle },
    async closeSubscription(current) { await current.close() },
    emit(update) { callback?.(update) },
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

const UPDATE_SHA = 'a'.repeat(64)

function fakeManifest(version = '0.2.0') {
  const assetPath = `linux-x64/app-${version}.deb`
  return {
    version,
    generatedAt: '2026-01-01T00:00:00.000Z',
    assets: { [assetPath]: { sha256: UPDATE_SHA, size: 8 } },
    signature: { algorithm: 'Ed25519', value: 'AA==' },
  }
}

function fakeUpdateDeps(overrides = {}) {
  const manifest = overrides.manifest ?? fakeManifest()
  const calls = { fetch: 0, downloads: [], installed: [], progress: [] }
  const updates = {
    target: { platform: 'linux', arch: 'x64' },
    downloadDirFor: () => '/fake/updates',
    assetBaseUrl: 'https://example.test/release',
    fetchManifest: async () => { calls.fetch += 1; return manifest },
    downloadAsset: async (url, destination) => { calls.downloads.push(url); return destination },
    hashFile: async () => UPDATE_SHA,
    statFile: async () => 8,
    signatureVerifier: async () => true,
    onInstalled: (file) => calls.installed.push(file),
    onProgress: (event) => calls.progress.push(event.step),
    ...overrides.updates,
  }
  return { updates, calls, manifest }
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
  await withPairHost(async (invite) => {
    await withSidecar(async ({ port, directory }) => {
      const added = await post(port, 'device.add', { invitation: inviteText(invite) })
      assert.equal(added.status, 200)
      assert.equal(added.body.device.instanceId, invite.instanceId)
      assert.equal(added.body.device.status, 'ready')

      const listed = await post(port, 'device.list', {})
      assert.equal(listed.body.devices.length, 1)
      assert.equal(listed.body.devices[0].windowUrl, '')
      assert.ok(!JSON.stringify(listed.body).includes('dir-token'))

      const opened = await post(port, 'device.open', { instanceId: invite.instanceId })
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
      assert.deepEqual(status.body.subscriptions, [invite.instanceId])

      directory.emit({ online: false, routes: [] })
      const offline = await post(port, 'route.status', {})
      assert.equal(offline.body.devices[0].status, 'offline')
      await assert.rejects(() => fetch(url))

      const removed = await post(port, 'device.remove', { instanceId: invite.instanceId })
      assert.deepEqual(removed.body, { ok: true })
      assert.deepEqual((await post(port, 'device.list', {})).body.devices, [])
    })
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
  await withPairHost(async (invite) => {
    await withSidecar(async ({ port, directory }) => {
      // 票据必须 43 字符 base64url；把票据换成乱码才是真正无效的邀请。
      const badInvite = await post(port, 'device.add', {
        invitation: inviteText(invite, { ticket: 'not-a-ticket' }),
      })
      assert.equal(badInvite.status, 400)
      assert.equal(badInvite.body.error, 'invalid_invitation')

      const missing = await post(port, 'device.open', { instanceId: 'inst-nope' })
      assert.equal(missing.status, 400)
      assert.equal(missing.body.error, 'device_not_found')

      assert.equal((await post(port, 'device.add', { invitation: inviteText(invite) })).status, 200)
      await post(port, 'device.open', { instanceId: invite.instanceId })
      directory.emit({ online: false, routes: [] })
      const blocked = await post(port, 'device.open', { instanceId: invite.instanceId })
      assert.equal(blocked.status, 400)
      assert.equal(blocked.body.error, 'device_offline')
    })
  })
})

test('侧车返回系统分配的回环端口，且必须用共享连接引擎', async () => {
  await withSidecar(async ({ sidecar }) => {
    assert.equal(sidecar.address.address, '127.0.0.1')
    assert.ok(sidecar.address.port > 0)
    assert.equal(sidecar.engine, 'shared')
  })
})

test('update.check 用请求带的当前版本判新旧，回传两侧版本', async () => {
  assert.deepEqual([...UPDATE_ROUTES], ['update.check', 'update.install'])
  const { updates } = fakeUpdateDeps()
  await withSidecar(async ({ port }) => {
    const newer = await post(port, 'update.check', { currentVersion: '0.1.0' })
    assert.equal(newer.status, 200)
    assert.deepEqual(newer.body, {
      currentVersion: '0.1.0', manifestVersion: '0.2.0', available: true,
    })

    const older = await post(port, 'update.check', { currentVersion: '0.3.0' })
    assert.equal(older.status, 200)
    assert.deepEqual(older.body, {
      currentVersion: '0.3.0', manifestVersion: '0.2.0', available: false,
    })
  }, { updates })
})

test('update.check 清单校验失败给明确错误码，不漏网络细节', async () => {
  const { updates } = fakeUpdateDeps({
    updates: { fetchManifest: async () => ({ version: 'not-a-version' }) },
  })
  await withSidecar(async ({ port }) => {
    const checked = await post(port, 'update.check', { currentVersion: '0.1.0' })
    assert.equal(checked.status, 400)
    assert.equal(checked.body.error, 'update_invalid_manifest')
    assert.ok(!JSON.stringify(checked.body).includes('HTTP'))
  }, { updates })
})

test('update.install 重新拉清单、验签后只回传已下载文件路径', async () => {
  const { updates, calls } = fakeUpdateDeps()
  await withSidecar(async ({ port }) => {
    const installed = await post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    assert.equal(installed.status, 200)
    assert.deepEqual(installed.body, { version: '0.2.0', file: '/fake/updates/app-0.2.0.deb' })
    assert.equal(calls.fetch, 1)
    assert.deepEqual(calls.downloads, ['https://example.test/release/app-0.2.0.deb'])
    assert.deepEqual(calls.installed, ['/fake/updates/app-0.2.0.deb'])
    assert.ok(calls.progress.includes('verify'))
    assert.ok(calls.progress.includes('install'))
  }, { updates })
})

test('下载 URL 用清单条目 basename 的空格转点，适配扁平化的 release 资产名', async () => {
  const assetPath = 'darwin-arm64/DSH Launcher_0.1.0_aarch64.dmg'
  const manifest = {
    version: '0.2.0',
    assets: { [assetPath]: { sha256: UPDATE_SHA, size: 8, notarized: true } },
    signature: { algorithm: 'Ed25519', value: 'AA==' },
  }
  const { updates, calls } = fakeUpdateDeps({
    manifest,
    updates: { target: { platform: 'darwin', arch: 'arm64' } },
  })
  await withSidecar(async ({ port }) => {
    const installed = await post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    assert.equal(installed.status, 200)
    assert.deepEqual(calls.downloads, [
      'https://example.test/release/DSH.Launcher_0.1.0_aarch64.dmg',
    ])
    assert.equal(installed.body.file, '/fake/updates/DSH Launcher_0.1.0_aarch64.dmg')
  }, { updates })
})

test('验签失败不回传路径也不进入安装步骤', async () => {
  const { updates, calls } = fakeUpdateDeps({
    updates: { signatureVerifier: async () => false },
  })
  await withSidecar(async ({ port }) => {
    const installed = await post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    assert.equal(installed.status, 400)
    assert.equal(installed.body.error, 'update_install_failed')
    assert.deepEqual(calls.installed, [])
    assert.ok(!calls.progress.includes('install'))
  }, { updates })
})

test('同一时刻只允许一个安装，前一个完成后可以继续安装', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let started
  const startedSignal = new Promise((resolve) => { started = resolve })
  const { updates } = fakeUpdateDeps({
    updates: {
      downloadAsset: async (url, destination) => {
        started()
        await gate
        return destination
      },
    },
  })
  await withSidecar(async ({ port }) => {
    const first = post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    await startedSignal
    const second = await post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    assert.equal(second.status, 400)
    assert.equal(second.body.error, 'update_busy')
    release()
    assert.equal((await first).status, 200)
    const third = await post(port, 'update.install', { version: '0.2.0', currentVersion: '0.1.0' })
    assert.equal(third.status, 200)
  }, { updates })
})

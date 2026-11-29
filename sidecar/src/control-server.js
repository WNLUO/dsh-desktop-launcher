/**
 * 文件用途：侧车对主程序暴露的仅本机控制口骨架。
 *
 * 只监听 127.0.0.1。所有路由先返回 501，等共享包抽出来后再接；这里不做配对、
 * 不碰凭据、不启动窗口。主程序拿到系统分配的端口后才去连这个口。
 * 2026-11-29：接上五条路由；凭据不出本机，错误按 code/message 返回。
 */

import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { CONTROL_HOST, assertLoopbackHost, controlBindAddress } from './config.js'
import { BindingStore } from './binding-store.js'
import { parseInvitation, pair } from './pairing.js'
import { mergeCandidates, selectCandidates, noteCandidateFailure, noteCandidateSuccess } from './router.js'
import * as transport from './transport.js'
import * as gateway from './local-gateway.js'
import * as directory from './directory-subscription.js'

/** 未来控制口的路由名，先列出来对接口，不代表已经实现。 */
export const CONTROL_ROUTES = Object.freeze([
  'device.list',
  'device.add',
  'device.open',
  'device.remove',
  'route.status',
])

const MAX_BODY_BYTES = 1024 * 1024

class RouteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function fail(code, message) {
  throw new RouteError(code, message)
}

function sameToken(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right)
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new RouteError('body_too_large', '请求体过大'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!chunks.length) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
      } catch {
        reject(new RouteError('invalid_body', '请求体不是合法 JSON'))
      }
    })
    request.on('error', reject)
  })
}

export function createControlServer(dependencies = {}) {
  const store = dependencies.bindingStore ?? new BindingStore()
  const links = dependencies.transport ?? transport
  const windows = dependencies.gateway ?? gateway
  const control = dependencies.directory ?? directory
  const localToken = dependencies.token ?? process.env.DSH_CONTROL_TOKEN ?? ''

  const online = new Map()
  const routes = new Map()
  const sessions = new Map()
  const windowUrls = new Map()
  const subscriptions = new Map()

  const statusOf = (instanceId) => {
    if (online.get(instanceId) === false) return 'offline'
    if (sessions.has(instanceId) && windowUrls.has(instanceId)) return 'connected'
    return 'ready'
  }

  const publicDevice = async (row) => {
    const full = await store.get(row.instanceId)
    return {
      instanceId: row.instanceId,
      name: row.name,
      status: statusOf(row.instanceId),
      routes: mergeCandidates(full ?? row, routes.get(row.instanceId) ?? []).map(({ url, channel }) => ({ url, channel })),
      windowUrl: windowUrls.get(row.instanceId) ?? '',
    }
  }

  const ensureSubscription = async (instanceId, binding, reason) => {
    if (subscriptions.has(instanceId) || !binding?.directory?.baseUrl) return
    const handle = await control.subscribe(instanceId, binding.directory.token, (update) => {
      online.set(instanceId, update.online)
      if (update.routes.length) {
        routes.set(instanceId, update.routes)
        void store.updateRoutes(instanceId, update.routes).catch(() => {})
      }
      if (!update.online) {
        const sessionId = sessions.get(instanceId)
        if (sessionId) void windows.revokeGatewaysForSession(sessionId).catch(() => {})
        void links.revokeSessionsForInstance(instanceId).catch(() => {})
        sessions.delete(instanceId)
        windowUrls.delete(instanceId)
      }
    }, {
      baseUrl: binding.directory.baseUrl,
      historyKey: binding.directory.historyKey,
      reason,
    })
    if (handle) subscriptions.set(instanceId, handle)
  }

  const closeDevice = async (instanceId) => {
    const sessionId = sessions.get(instanceId)
    if (sessionId) await windows.revokeGatewaysForSession(sessionId)
    await links.revokeSessionsForInstance(instanceId)
    const subscription = subscriptions.get(instanceId)
    if (subscription) await control.closeSubscription(subscription)
    sessions.delete(instanceId)
    windowUrls.delete(instanceId)
    subscriptions.delete(instanceId)
    online.delete(instanceId)
    routes.delete(instanceId)
  }

  const handlers = {
    'device.list': async () => {
      const rows = await store.list()
      return { devices: await Promise.all(rows.map(publicDevice)) }
    },

    'device.add': async (body) => {
      let invitation
      try {
        invitation = parseInvitation(body.invitation ?? body.text)
      } catch (error) {
        fail('invalid_invitation', error.message || '邀请串无效')
      }
      const candidates = selectCandidates(mergeCandidates(invitation, []))
      if (!candidates.length) fail('invalid_invitation', '邀请未包含可用线路')

      let sessionId
      try {
        ;({ sessionId } = await links.connect(candidates[0], {
          instanceId: invitation.instanceId,
          ticket: invitation.ticket,
        }))
        const bound = await pair(invitation, links.getSession(sessionId))
        await store.upsertFromPairing(bound)
        return { device: { instanceId: bound.instanceId, name: bound.name, status: 'ready' } }
      } catch (error) {
        if (error instanceof RouteError) throw error
        fail('pair_failed', error.message || '配对失败')
      } finally {
        if (sessionId) await links.disconnect(sessionId).catch(() => {})
      }
    },

    'device.open': async (body) => {
      const instanceId = String(body.instanceId ?? '').trim()
      const binding = await store.get(instanceId)
      if (!binding) fail('device_not_found', '设备尚未绑定')
      if (online.get(instanceId) === false) fail('device_offline', '设备离线')

      await closeDevice(instanceId)
      const candidates = selectCandidates(mergeCandidates(binding, routes.get(instanceId) ?? []))
      for (const candidate of candidates.slice(0, 4)) {
        let sessionId
        try {
          ;({ sessionId } = await links.connect(candidate, { instanceId, ticket: binding.ticket }))
          if (!links.getSession(sessionId)) throw new Error('会话未建立')
          const entry = await windows.openGateway(links.getSession(sessionId))
          sessions.set(instanceId, sessionId)
          windowUrls.set(instanceId, entry.url)
          noteCandidateSuccess(candidate.url)
          // 总控里没有这台设备不影响打开窗口，订阅失败只退回现有机制。
          await ensureSubscription(instanceId, binding, 'startup').catch(() => {})
          return { url: entry.url }
        } catch (error) {
          noteCandidateFailure(candidate.url)
          if (sessionId) await links.disconnect(sessionId).catch(() => {})
        }
      }
      await ensureSubscription(instanceId, binding, 'routes-failed').catch(() => {})
      fail('route_unavailable', '现有线路都连不上')
    },

    'device.remove': async (body) => {
      const instanceId = String(body.instanceId ?? '').trim()
      if (!instanceId) fail('device_not_found', '缺少实例号')
      await closeDevice(instanceId)
      await store.remove(instanceId)
      return { ok: true }
    },

    'route.status': async () => ({
      devices: await Promise.all((await store.list()).map(publicDevice)),
      subscriptions: [...subscriptions.keys()],
    }),
  }

  return http.createServer(async (request, response) => {
    try {
      if (request.method !== 'POST') fail('method_not_allowed', '控制口只接受 POST')
      if (localToken && !sameToken(request.headers['x-dsh-control-token'], localToken)) {
        fail('unauthorized', '本机控制令牌无效')
      }
      const path = new URL(request.url ?? '/', `http://${CONTROL_HOST}`).pathname
      const route = decodeURIComponent(path.replace(/^\/+/, ''))
      if (!CONTROL_ROUTES.includes(route)) fail('unknown_route', '未知路由')
      const body = await readBody(request)
      sendJson(response, 200, await handlers[route](body))
    } catch (error) {
      const status = error instanceof RouteError
        ? ({ method_not_allowed: 405, unauthorized: 401, unknown_route: 404, invalid_body: 400, body_too_large: 413 }[error.code] ?? 400)
        : 500
      sendJson(response, status, { error: error.code ?? 'internal_error', message: error.message ?? '' })
    }
  })
}

/** 监听参数经过回环校验后才交给 http server，返回实际地址。 */
export function listenControl(server, options = {}) {
  const { host = CONTROL_HOST, port = 0 } = controlBindAddress(options.port)
  assertLoopbackHost(host)
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(server.address())
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

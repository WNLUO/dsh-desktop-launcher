/**
 * 文件用途：侧车对主程序暴露的仅本机控制口骨架。
 *
 * 只监听 127.0.0.1。所有路由先返回 501，等共享包抽出来后再接；这里不做配对、
 * 不碰凭据、不启动窗口。主程序拿到系统分配的端口后才去连这个口。
 * 2026-11-29：接上五条路由；凭据不出本机，错误按 code/message 返回。
 * 2026-11-29：再接 update.check / update.install；清单与下载全部可注入，验签不过不回传安装包。
 * 2026-11-29：device.open 改用共享 openRemoteStream + createLocalGateway 开远程网页；
 * 关闭设备时关对应网关，线路失败退避与总控订阅、在线状态语义不动。
 */

import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import * as updater from './updater.js'
import { CONTROL_HOST, assertLoopbackHost, controlBindAddress } from './config.js'
import { BindingStore } from './binding-store.js'
import { parseInvitation, pair, getRemoteEngine } from './pairing.js'
import { mergeCandidates, selectCandidates, noteCandidateFailure, noteCandidateSuccess } from './router.js'
import * as transport from './transport.js'
import * as gateway from './local-gateway.js'
import * as directory from './directory-subscription.js'

/** 设备管理路由的最小集合。 */
export const CONTROL_ROUTES = Object.freeze([
  'device.list',
  'device.add',
  'device.open',
  'device.remove',
  'route.status',
])

/** 更新路由单独成表，和设备管理路由分开，便于各自守住自己的最小集合。 */
export const UPDATE_ROUTES = Object.freeze([
  'update.check',
  'update.install',
])

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_MANIFEST_URL = 'https://github.com/WNLUO/dsh-desktop-launcher/releases/latest/download/launcher-manifest.json'
const DEFAULT_ASSET_BASE_URL = 'https://github.com/WNLUO/dsh-desktop-launcher/releases/latest/download'
const VERSION = /^\d+(?:\.\d+)*$/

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
  const openStream = dependencies.openRemoteStream ?? transport.openRemoteStream
  const leaseMs = dependencies.leaseMs ?? getRemoteEngine()?.LEASE_MS ?? 60 * 60 * 1000
  const localToken = dependencies.token ?? process.env.DSH_CONTROL_TOKEN ?? ''
  const updates = dependencies.updates ?? {}
  const manifestUrl = updates.manifestUrl ?? process.env.DSH_LAUNCHER_MANIFEST_URL ?? DEFAULT_MANIFEST_URL
  const assetBaseUrl = updates.assetBaseUrl ?? DEFAULT_ASSET_BASE_URL
  const readManifest = updates.fetchManifest ?? updater.fetchManifest
  const saveAsset = updates.downloadAsset ?? updater.downloadAsset
  const checkForUpdate = updates.checkForUpdate ?? updater.checkForUpdate
  const performUpdate = updates.performUpdate ?? updater.performUpdate
  const downloadDirFor = updates.downloadDirFor
    ?? ((version) => path.join(os.tmpdir(), 'dsh-launcher-update', version))
  let installing = null

  // 清单校验失败要明确报错，又不能把网络细节漏给前端。
  const loadReleaseManifest = async (url) => {
    const raw = await readManifest(url)
    try {
      return updater.validateManifest(raw)
    } catch {
      fail('update_invalid_manifest', '更新清单校验失败')
    }
  }

  // GitHub release 把资产名扁平化了：清单键里的空格在 release 上变成点，也没有平台前缀目录。
  // 所以下载 URL 只能用条目 basename（或清单自带的 downloadName）拼，不能用 asset.path 整段拼。
  const downloadReleaseAsset = async (_url, destination, asset) => {
    const name = asset?.downloadName || path.basename(String(asset?.path ?? '')).replace(/ /g, '.')
    const url = `${assetBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(name)}`
    return saveAsset(url, destination, asset)
  }

  const currentVersionOf = (body) => {
    const provided = String(body?.currentVersion ?? '').trim()
    if (!provided) return updater.localVersion()
    if (!VERSION.test(provided)) fail('invalid_version', '版本号无效')
    return provided
  }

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
    await windows.closeGateway(instanceId)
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
      let expiresAt = Date.now() + leaseMs
      let activeRoute = null
      const sessionId = `gw-${instanceId}`
      // 线路要等窗口真正访问入口时才建流：connect 里逐条拨，成功那条记下来交给共享网关。
      const entry = windows.openGateway({
        instanceId,
        sessionId,
        expiresAt,
        connect: async () => {
          const failures = []
          for (const route of candidates.slice(0, 4)) {
            try {
              const connection = await openStream(binding, route, { expiresAt })
              activeRoute = route
              noteCandidateSuccess(activeRoute.url)
              return { stream: connection.stream, host: connection.host }
            } catch (error) {
              noteCandidateFailure(route.url)
              failures.push(`${route.channel ?? 'route'}:${error?.code ?? 'REMOTE_CONNECT'}`)
            }
          }
          // 过渡页只显示「连接不上」，把每条线路的错误码带出来，用户和排查都能看清。
          throw Object.assign(new Error('现有线路都连不上'), { code: 'REMOTE_CONNECT', details: failures })
        },
        // 网关按窗口使用情况自动续期时同步期限，后续重连沿用新期限。
        onRenew: (deadline) => { expiresAt = deadline },
        onExpire: () => {
          sessions.delete(instanceId)
          windowUrls.delete(instanceId)
        },
        onError: () => {
          if (activeRoute) noteCandidateFailure(activeRoute.url)
        },
      })
      try {
        const result = await entry.start()
        sessions.set(instanceId, sessionId)
        windowUrls.set(instanceId, result.url)
        // 总控里没有这台设备不影响打开窗口，订阅失败只退回现有机制。
        await ensureSubscription(instanceId, binding, 'startup').catch(() => {})
        return { url: result.url }
      } catch (error) {
        await windows.closeGateway(instanceId)
        fail('route_unavailable', error?.message || '窗口入口启动失败')
      }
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

    'update.check': async (body) => {
      const currentVersion = currentVersionOf(body)
      let result
      try {
        result = await checkForUpdate({
          manifestUrl,
          currentVersion,
          fetchManifest: loadReleaseManifest,
        })
      } catch (error) {
        if (error instanceof RouteError) throw error
        fail('update_check_failed', '检查更新失败')
      }
      return {
        currentVersion,
        manifestVersion: result.manifest.version,
        available: result.available,
      }
    },

    'update.install': async (body) => {
      if (installing) fail('update_busy', '已有安装在进行中')
      const currentVersion = currentVersionOf(body)
      const version = String(body.version ?? '').trim()
      if (!version) fail('invalid_version', '缺少要安装的版本号')

      const task = (async () => {
        let manifest
        try {
          manifest = await loadReleaseManifest(manifestUrl)
        } catch (error) {
          if (error instanceof RouteError) throw error
          fail('update_install_failed', '安装更新失败')
        }
        if (manifest.version !== version) fail('version_mismatch', '更新清单版本与请求不符')
        if (!updater.isNewerVersion(manifest.version, currentVersion)) fail('update_outdated', '没有可安装的新版本')

        let installedFile = null
        let result
        try {
          result = await performUpdate({
            manifest,
            currentVersion,
            target: updates.target ?? { platform: process.platform, arch: process.arch },
            assetBaseUrl,
            downloadDir: downloadDirFor(manifest.version),
            downloadAsset: downloadReleaseAsset,
            hashFile: updates.hashFile,
            statFile: updates.statFile,
            signatureVerifier: updates.signatureVerifier ?? updater.createEd25519Verifier(),
            onProgress: updates.onProgress ?? (() => {}),
            install: async ({ file }) => {
              installedFile = file
              if (typeof updates.onInstalled === 'function') await updates.onInstalled(file)
            },
          })
        } catch (error) {
          if (error instanceof RouteError) throw error
          fail('update_install_failed', '更新包下载或验签失败')
        }
        if (!result.updated || !installedFile) fail('update_install_failed', '更新包未就绪')
        return { version: result.version, file: installedFile }
      })()

      installing = task
      try {
        return await task
      } finally {
        installing = null
      }
    },
  }

  return http.createServer(async (request, response) => {
    try {
      if (request.method !== 'POST') fail('method_not_allowed', '控制口只接受 POST')
      if (localToken && !sameToken(request.headers['x-dsh-control-token'], localToken)) {
        fail('unauthorized', '本机控制令牌无效')
      }
      const path = new URL(request.url ?? '/', `http://${CONTROL_HOST}`).pathname
      const route = decodeURIComponent(path.replace(/^\/+/, ''))
      if (!CONTROL_ROUTES.includes(route) && !UPDATE_ROUTES.includes(route)) fail('unknown_route', '未知路由')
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

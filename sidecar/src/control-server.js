/**
 * 文件用途：侧车对主程序暴露的仅本机控制口。
 *
 * 只监听 127.0.0.1。所有路由用 POST + 本机令牌；这里不做配对协议、不碰凭据原文、
 * 不启动窗口。主程序拿到系统分配的端口后才去连这个口。
 * 2026-11-29：接上五条路由；凭据不出本机，错误按 code/message 返回。
 * 2026-11-29：再接 update.check / update.install；清单与下载全部可注入，验签不过不回传安装包。
 * 2026-11-29：device.open 改用共享 openRemoteStream + createLocalGateway 开远程网页；
 * 关闭设备时关对应网关，线路失败退避与总控订阅、在线状态语义不动。
 * 2026-11-29：新增 status / diag；device.open 先按共享选路策略逐条探测（每种通道都试到），
 * 失败把每条线路的 url/channel/错误码放进 details，错误码保留共享引擎原值；
 * 未过期的网关直接复用（入口重签但不重建网关）；update 透传 notes/appName/preferredExtension，
 * 失败带 stage；失败清该版本临时目录，成功把安装包留给主程序安装。
 */

import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { rm } from 'node:fs/promises'
import { timingSafeEqual } from 'node:crypto'
import * as updater from './updater.js'
import { CONTROL_HOST, assertLoopbackHost, controlBindAddress } from './config.js'
import { BindingStore } from './binding-store.js'
import { parseInvitation, pair, getRemoteEngine } from './pairing.js'
import {
  mergeCandidates, selectCandidates, noteCandidateFailure, noteCandidateSuccess,
  createRoutePolicyAdapter,
} from './router.js'
import * as transport from './transport.js'
import * as gateway from './local-gateway.js'
import * as directory from './directory-subscription.js'

/** 设备管理路由：CLI / 面板都从这里取设备与状态。 */
export const CONTROL_ROUTES = Object.freeze([
  'status',
  'diag',
  'device.list',
  'device.add',
  'device.open',
  'device.close',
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
const UPDATE_STAGES = new Set(['manifest', 'download', 'verify', 'install'])

/** 共享引擎的错误码 → 可直接展示的中文；没有映射的按兜底文案，绝不把英文原话漏给界面。 */
const ERROR_TEXT = Object.freeze({
  REMOTE_AUTH: '远端未授权或本机凭据已失效',
  REMOTE_CONNECT: '所有线路都连不上',
  REMOTE_TIMEOUT: '连接远端超时',
  REMOTE_EXPIRED: '本次访问已到期，请重新打开',
  REMOTE_REVOKED: '远端已撤销这台设备的授权',
  REMOTE_VERSION: '远端协议版本不兼容，请先升级一端',
  REMOTE_PROXY: '网络代理要求认证',
  REMOTE_PROXY_CONFIGURED: '系统代理配置导致连接失败',
  REMOTE_INTERCEPTED: '线路返回的是网页而不是协议响应，可能被网络拦截',
  REMOTE_HELPER_RESTARTING: '隧道助手正在恢复，请稍后重试',
  REMOTE_INVITATION: '邀请串无效或已过期',
  DIRECTORY_UNAVAILABLE: '当前运行时不支持总控订阅',
  DIRECTORY_TIMEOUT: '总控订阅连接超时',
  DIRECTORY_CONNECT: '总控订阅连接失败',
  DIRECTORY_SEND: '总控订阅指令发送失败',
})

function readableError(code, fallback = '远程连接失败') {
  return ERROR_TEXT[code] ?? fallback
}

class RouteError extends Error {
  constructor(code, message, details, stage) {
    super(message)
    this.code = code
    if (Array.isArray(details) && details.length) this.details = details
    if (stage) this.stage = stage
  }
}

function fail(code, message) {
  throw new RouteError(code, message)
}

function failWith(code, message, details, stage) {
  throw new RouteError(code, message, details, stage)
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

/** 共享引擎错误码原样回传；只有我们自己没归类的异常才落到 internal_error。 */
function statusOfError(error) {
  if (error instanceof RouteError) {
    return ({ method_not_allowed: 405, unauthorized: 401, unknown_route: 404, invalid_body: 400, body_too_large: 413 }[error.code] ?? 400)
  }
  const code = typeof error?.code === 'string' ? error.code : ''
  if (/^REMOTE_|^DIRECTORY_|^update_/.test(code)) return 400
  return 500
}

function errorBodyOf(error) {
  const code = error instanceof RouteError
    ? error.code
    : (typeof error?.code === 'string' && error.code ? error.code : 'internal_error')
  const body = {
    error: code,
    message: error instanceof RouteError
      ? error.message
      : (readableError(code, code === 'internal_error' ? '侧车内部错误' : '远程连接失败')),
  }
  if (Array.isArray(error?.details) && error.details.length) body.details = error.details
  if (error?.stage && UPDATE_STAGES.has(error.stage)) body.stage = error.stage
  return body
}

/** 把共享引擎的失败证据收敛成 details 元素：只留地址、通道、耗时与错误码。 */
function evidenceOf(results) {
  return results.map((item) => ({
    url: item.route?.url ?? item.url ?? '',
    channel: item.route?.channel ?? item.channel ?? '',
    ok: Boolean(item.ok),
    latencyMs: item.ok && Number.isFinite(item.latencyMs) ? item.latencyMs : null,
    code: item.ok ? null : (item.code || 'REMOTE_CONNECT'),
  }))
}

export function createControlServer(dependencies = {}) {
  const store = dependencies.bindingStore ?? new BindingStore()
  const links = dependencies.transport ?? transport
  const windows = dependencies.gateway ?? gateway
  const control = dependencies.directory ?? directory
  const injectedOpenStream = dependencies.openRemoteStream ?? null
  const openStream = injectedOpenStream ?? transport.openRemoteStream
  // 探测只在真引擎上做：自检注入假 openRemoteStream 时没有配套探测器，跳过探测直接按序开。
  const probeRemote = dependencies.probeRemote ?? (injectedOpenStream ? null : transport.probeRemote)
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
  let startedAt = Date.now()

  // 清单校验失败要明确报错，又不能把网络细节漏给前端。
  const loadReleaseManifest = async (url) => {
    const raw = await readManifest(url)
    try {
      return updater.validateManifest(raw)
    } catch {
      failWith('update_invalid_manifest', '更新清单校验失败', undefined, 'manifest')
    }
  }

  // GitHub release 把资产名扁平化了：清单键里的空格在 release 上变成点，也没有平台前缀目录。
  // 所以下载 URL 只能用条目 basename（或清单自带的 downloadName）拼，不能用 asset.path 整段拼。
  // 第 4 个参数（下载选项：进度 / 超时 / fetch）必须原样透传给默认下载器，流式校验才拿得到。
  const downloadReleaseAsset = async (_url, destination, asset, downloadOptions) => {
    const name = asset?.downloadName || path.basename(String(asset?.path ?? '')).replace(/ /g, '.')
    const url = `${assetBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(name)}`
    return saveAsset(url, destination, asset, downloadOptions)
  }

  const currentVersionOf = (body) => {
    const provided = String(body?.currentVersion ?? '').trim()
    if (!provided) return updater.localVersion()
    if (!VERSION.test(provided)) fail('invalid_version', '版本号无效')
    return provided
  }

  /** 更新链路的失败：保留错误码，追加 UpdateError 的 stage 与可读中文。 */
  const failUpdate = (error, fallbackCode) => {
    if (error instanceof RouteError) throw error
    const stage = UPDATE_STAGES.has(error?.stage) ? error.stage : undefined
    const code = typeof error?.code === 'string' && error.code ? error.code : fallbackCode
    const message = typeof error?.message === 'string' && error.message ? error.message : '更新失败'
    failWith(code, message, undefined, stage)
  }

  const online = new Map()
  const routes = new Map()
  const sessions = new Map()
  const windowUrls = new Map()
  const subscriptions = new Map()
  const gatewayStates = new Map()
  const directoryStates = new Map()
  const policies = new Map()

  const statusOf = (instanceId) => {
    if (online.get(instanceId) === false) return 'offline'
    if (sessions.has(instanceId) && windowUrls.has(instanceId)) return 'connected'
    return 'ready'
  }

  /** 每台设备一个共享选路策略实例，证据跨多次打开累积。 */
  const policyFor = (instanceId) => {
    if (!policies.has(instanceId)) policies.set(instanceId, createRoutePolicyAdapter(instanceId))
    return policies.get(instanceId)
  }

  const markDirectory = (instanceId, patch) => {
    const previous = directoryStates.get(instanceId)
      ?? { reachable: false, online: null, addresses: 0, error: null }
    directoryStates.set(instanceId, { ...previous, ...patch })
  }

  const publicDevice = async (row) => {
    const full = await store.get(row.instanceId)
    return {
      id: full?.id ?? '',
      instanceId: row.instanceId,
      name: row.name,
      status: statusOf(row.instanceId),
      routes: mergeCandidates(full ?? row, routes.get(row.instanceId) ?? []).map(({ url, channel }) => ({ url, channel })),
      windowUrl: windowUrls.get(row.instanceId) ?? '',
    }
  }

  const ensureSubscription = async (instanceId, binding, reason) => {
    if (subscriptions.has(instanceId)) return
    if (!binding?.directory?.baseUrl) {
      markDirectory(instanceId, { reachable: false })
      return
    }
    let handle
    try {
      handle = await control.subscribe(instanceId, binding.directory.token, (update) => {
      online.set(instanceId, update.online)
      if (update.routes.length) {
        routes.set(instanceId, update.routes)
        void store.updateRoutes(instanceId, update.routes).catch(() => {})
      }
      markDirectory(instanceId, {
        reachable: true,
        online: update.online,
        addresses: Array.isArray(update.addresses) ? update.addresses.length : update.routes.length,
        error: null,
      })
      if (!update.online) {
        const sessionId = sessions.get(instanceId)
        if (sessionId) void windows.revokeGatewaysForSession(sessionId).catch(() => {})
        void links.revokeSessionsForInstance(instanceId).catch(() => {})
        sessions.delete(instanceId)
        windowUrls.delete(instanceId)
        gatewayStates.delete(instanceId)
      }
    }, {
      baseUrl: binding.directory.baseUrl,
      historyKey: binding.directory.historyKey,
      reason,
        onError: (error) => {
          // 订阅解封失败 / 断线都要让 diag 看见，不再静默吞掉。
          markDirectory(instanceId, {
            reachable: false,
            error: error?.code || error?.message || 'DIRECTORY_ERROR',
          })
        },
      })
    } catch (error) {
      markDirectory(instanceId, {
        reachable: false,
        error: error?.code || error?.message || 'DIRECTORY_ERROR',
      })
      throw error
    }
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
    gatewayStates.delete(instanceId)
    directoryStates.delete(instanceId)
    online.delete(instanceId)
    routes.delete(instanceId)
  }

  const handlers = {
    status: async () => ({
      ok: true,
      sidecar: {
        pid: process.pid,
        port: server.address()?.port ?? 0,
        startedAt,
        engine: getRemoteEngine() ? 'shared' : 'fallback',
      },
      bindings: (await store.list()).length,
      gateways: typeof windows.listGateways === 'function' ? windows.listGateways().length : gatewayStates.size,
      subscriptions: subscriptions.size,
    }),

    diag: async (body) => {
      const instanceId = String(body.instanceId ?? '').trim()
      if (!instanceId) fail('invalid_instance', '缺少实例号')
      const binding = await store.get(instanceId)
      if (!binding) fail('device_not_found', '设备尚未绑定')

      const device = {
        instanceId,
        name: binding.name,
        status: statusOf(instanceId),
        routes: mergeCandidates(binding, routes.get(instanceId) ?? [])
          .map(({ url, channel }) => ({ url, channel })),
      }
      const state = directoryStates.get(instanceId)
      const directoryInfo = {
        reachable: Boolean(state?.reachable),
        online: state?.online ?? null,
        addresses: state?.addresses ?? 0,
        // 订阅没走成时把原因带出来，diag 才看得出是断线、解封失败还是不支持。
        ...(state?.error && !state.reachable ? { error: state.error } : {}),
      }

      let connections
      if (body.probe === true) {
        if (!device.routes.length) {
          connections = []
        } else {
          if (!probeRemote) fail('engine_unavailable', '共享连接引擎不可用：缺少 probeRemote')
          try {
            const probed = await transport.probeRoutes(binding, device.routes, probeRemote)
            connections = evidenceOf(probed).map((item) => ({
              channel: item.channel,
              url: item.url,
              ok: item.ok,
              latencyMs: item.latencyMs,
              errorCode: item.code,
            }))
          } catch (error) {
            failWith('probe_failed', readableError(error?.code, '线路探测失败'), undefined)
          }
        }
      }
      return { ok: true, device, directory: directoryInfo, ...(connections ? { connections } : {}) }
    },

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
        // 共享引擎的配对错误码原样回传，界面才能区分「邀请过期 / 线路不通 / 身份不符」。
        const code = typeof error?.code === 'string' && /^REMOTE_/.test(error.code) ? error.code : 'pair_failed'
        failWith(code, readableError(code, error?.message || '配对失败'))
      } finally {
        if (sessionId) await links.disconnect(sessionId).catch(() => {})
      }
    },

    'device.open': async (body) => {
      const instanceId = String(body.instanceId ?? '').trim()
      const binding = await store.get(instanceId)
      if (!binding) fail('device_not_found', '设备尚未绑定')
      if (online.get(instanceId) === false) fail('device_offline', '设备离线')

      // 幂等：网关没过期就复用同一个窗口入口（入口票是一次性的，重签一张，网关本身不重建）。
      const existing = gatewayStates.get(instanceId)
      if (existing && Date.now() < existing.expiresAt) {
        let url = existing.url
        try {
          const renewed = existing.entry?.openLink?.()
          if (renewed?.url) {
            url = renewed.url
            existing.url = url
            existing.expiresAt = renewed.expiresAt ?? existing.expiresAt
            windowUrls.set(instanceId, url)
          }
        } catch {
          // 网关已到期或已关：下面照常重建。
        }
        if (url) return { url }
      }

      await closeDevice(instanceId)
      const policy = policyFor(instanceId)
      // 候选 = 绑定快照 + 总控最新发现的线路；顺序由共享选路策略排，侧车不自作主张。
      let candidates = mergeCandidates(binding, routes.get(instanceId) ?? [])
      policy?.advance(candidates.length, Math.max(candidates.length, 1))

      // 先逐条探测（每种通道都真拨一次），拿实测时延排队；全都不通就地报错并带上每条证据。
      let probed = null
      if (probeRemote && candidates.length) {
        try {
          probed = await transport.probeRoutes(binding, candidates, probeRemote, { expiresAt: Date.now() + leaseMs })
        } catch (error) {
          failWith('route_unavailable', readableError(error?.code, '线路探测失败'))
        }
        const evidence = evidenceOf(probed)
        for (const item of probed) {
          if (item.ok) policy?.verified(item.route.url, item.latencyMs)
          else policy?.failure(item.route.url)
        }
        const reachable = probed.filter((item) => item.ok)
          .sort((a, b) => (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER))
        if (!reachable.length) {
          const codes = probed.map((item) => item.code).filter(Boolean)
          const code = transport.pickErrorCode(codes)
          failWith(code, readableError(code), evidence)
        }
        const reachableRoutes = new Set(reachable.map((item) => item.route))
        candidates = [
          ...reachable.map((item) => item.route),
          ...candidates.filter((route) => !reachableRoutes.has(route)),
        ]
      } else if (!candidates.length) {
        fail('route_unavailable', '这台电脑没有可用的线路地址')
      }

      const ordered = policy ? policy.order(candidates, existing?.routeUrl ?? '') : selectCandidates(candidates)
      let expiresAt = Date.now() + leaseMs
      let activeRoute = null
      const state = {
        entry: null, sessionId: `gw-${instanceId}`, url: '', routeUrl: '',
        expiresAt,
      }
      // 线路要等窗口真正访问入口时才建流：connect 里按策略逐条拨，成功那条记下来交给共享网关。
      const entry = windows.openGateway({
        instanceId,
        sessionId: state.sessionId,
        expiresAt,
        connect: async () => {
          try {
            // 探测已在打开时做过，这里不再重复拨：按探测排好的顺序直接开流，失败自动换下一条。
            const connection = await transport.openFirstRemoteStream(binding, ordered, {
              openStream: (target, route, options) => openStream(target, route, options),
              probe: null,
              expiresAt,
            })
            activeRoute = connection.route
            state.routeUrl = connection.route.url
            policy?.success(connection.route.url, connection.latencyMs)
            noteCandidateSuccess(connection.route.url)
            return { stream: connection.stream, host: connection.host }
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'REMOTE_CONNECT'
            policy?.failure(activeRoute?.url ?? ordered[0]?.url ?? '')
            // 过渡页与诊断只看 code / details；message 用可读中文。
            throw Object.assign(new Error(readableError(code)), {
              code,
              details: Array.isArray(error?.details) ? error.details : [],
            })
          }
        },
        // 网关按窗口使用情况自动续期时同步期限，后续重连沿用新期限。
        onRenew: (deadline) => {
          expiresAt = deadline
          state.expiresAt = deadline
        },
        onExpire: () => {
          sessions.delete(instanceId)
          windowUrls.delete(instanceId)
          gatewayStates.delete(instanceId)
        },
        onError: () => {
          if (activeRoute) {
            noteCandidateFailure(activeRoute.url)
            policy?.drop(activeRoute.url)
          }
        },
      })
      state.entry = entry

      try {
        const result = await entry.start()
        state.url = result.url
        state.expiresAt = result.expiresAt ?? expiresAt
        sessions.set(instanceId, state.sessionId)
        windowUrls.set(instanceId, result.url)
        gatewayStates.set(instanceId, state)
        // 总控里没有这台设备不影响打开窗口，订阅失败只退回现有机制。
        await ensureSubscription(instanceId, binding, 'startup').catch(() => {})
        return { url: result.url }
      } catch (error) {
        await windows.closeGateway(instanceId)
        if (error instanceof RouteError) throw error
        const code = typeof error?.code === 'string' && /^REMOTE_/.test(error.code)
          ? error.code
          : 'route_unavailable'
        failWith(code, readableError(code, '窗口入口启动失败'), error?.details)
      }
    },

    // 只关这台设备的网关 / 会话与订阅，绑定和凭据原样保留（下次还能直接再打开）。
    'device.close': async (body) => {
      const instanceId = String(body.instanceId ?? '').trim()
      if (!instanceId) fail('device_not_found', '缺少实例号')
      await closeDevice(instanceId)
      return { ok: true }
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
        failUpdate(error, 'update_check_failed')
      }
      const manifest = result.manifest
      return {
        currentVersion,
        manifestVersion: manifest.version,
        available: result.available,
        notes: typeof manifest.notes === 'string' ? manifest.notes : '',
        appName: typeof manifest.appName === 'string' ? manifest.appName : '',
      }
    },

    'update.install': async (body) => {
      if (installing) fail('update_busy', '已有安装在进行中')
      const currentVersion = currentVersionOf(body)
      const version = String(body.version ?? '').trim()
      if (!version) fail('invalid_version', '缺少要安装的版本号')
      const preferredExtension = String(
        body.preferredExtension ?? updates.preferredExtension ?? '',
      ).trim()

      const task = (async () => {
        let manifest
        try {
          manifest = await loadReleaseManifest(manifestUrl)
        } catch (error) {
          failUpdate(error, 'update_install_failed')
        }
        if (manifest.version !== version) fail('version_mismatch', '更新清单版本与请求不符')
        if (!updater.isNewerVersion(manifest.version, currentVersion)) fail('update_outdated', '没有可安装的新版本')

        const downloadDir = downloadDirFor(manifest.version)
        let installedFile = null
        let result
        try {
          result = await performUpdate({
            manifest,
            currentVersion,
            target: updates.target ?? { platform: process.platform, arch: process.arch },
            assetBaseUrl: manifest.assetBaseUrl || assetBaseUrl,
            downloadDir,
            preferredExtension,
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
          // 失败时把半截下载清掉；成功时安装包必须留着 —— 调用方（主程序）还要用它安装，
          // 这里删掉会让界面报「更新包已失效」。
          if (downloadDir && path.isAbsolute(downloadDir)) {
            await rm(downloadDir, { recursive: true, force: true }).catch(() => {})
          }
          failUpdate(error, 'update_install_failed')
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

  const server = http.createServer(async (request, response) => {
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
      sendJson(response, statusOfError(error), errorBodyOf(error))
    }
  })
  server.on('listening', () => { startedAt = Date.now() })
  return server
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

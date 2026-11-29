/**
 * 文件用途：邀请解析与配对接口。
 *
 * 远端生成一次性邀请（dshcomputer://v1?data=base64url），粘进启动器添加。邀请里只有
 * 实例号、名字、票据号、票据和线路快照；配对走共享连接引擎的真实协议，回包里的
 * 总控地址、令牌、实例历史密钥由引擎原样带出，交给 binding store 存本机凭据区。
 * 2026-11-29：邀请解析与配对全部委托 dsh-remote-engine，移除自造 dshpair 协议与本地回退；
 * 共享包取不到就明确报错，不再自己实现一套握手。
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const nodeRequire = createRequire(import.meta.url)
// 开发期回退顺序：环境变量 > 已安装包 > 与启动器平级的插件仓共享包。不写死任何本机绝对路径。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ENV_ENGINE = process.env.DSH_REMOTE_ENGINE
  ? resolve(REPO_ROOT, process.env.DSH_REMOTE_ENGINE) // 相对路径按仓库根解析，绝对路径原样保留
  : null
const DEV_ENGINE_CANDIDATES = [
  ENV_ENGINE,
  resolve(REPO_ROOT, '.engine/index.cjs'),
  resolve(REPO_ROOT, '../DSH-mobile/dsh-mobile-plugin/packages/remote-engine/index.cjs'),
  resolve(REPO_ROOT, '../dsh-mobile-plugin/packages/remote-engine/index.cjs'),
].filter(Boolean)

let engineLoaded = false
let engineCache = null

/**
 * 先取已安装的 dsh-remote-engine，没装则用开发期的共享包路径。
 * 这里只返回对象或 null，进程入口据此报状态；真正调用处用 requireEngine 报错。
 */
export function getRemoteEngine() {
  if (engineLoaded) return engineCache
  engineLoaded = true
  try {
    engineCache = nodeRequire('dsh-remote-engine')
  } catch {
    engineCache = null
  }
  if (!engineCache) {
    for (const candidate of DEV_ENGINE_CANDIDATES) {
      try {
        engineCache = nodeRequire(candidate)
        break
      } catch {
        // 换下一个候选；全取不到就留给调用方明确报错。
      }
    }
  }
  return engineCache
}

function requireEngine() {
  const engine = getRemoteEngine()
  if (!engine) throw new Error('共享连接引擎不可用')
  return engine
}

function requireEngineFn(name) {
  const fn = requireEngine()[name]
  if (typeof fn !== 'function') throw new Error(`共享连接引擎不可用：缺少 ${name}`)
  return fn
}

/** 提供给选路、总控订阅等模块取共享包里的同名单函数，没有就由调用方定夺。 */
export function engineFn(names, fallback = null) {
  const engine = getRemoteEngine()
  if (engine) {
    for (const name of names) {
      if (typeof engine[name] === 'function') return engine[name]
    }
  }
  return fallback
}

/**
 * 总控控制载荷的信封 AAD：`dsh-history-v1|control|<instanceId>`。
 * 与宿主 `mirror/history-blob.cjs`、App 侧信封逐字节一致，差一个字节都解不开。
 */
export function controlAad(instanceId) {
  return `dsh-history-v1|control|${String(instanceId ?? '')}`
}

/** 旧调用点还在按名字取这两个 v2 原语，仍从共享包取，不另留一套实现。 */
export function derivePairKey(ticket, instanceId) {
  const engine = requireEngine()
  if (typeof engine.e2ee?.derivePairKey !== 'function') throw new Error('共享连接引擎不可用：缺少 e2ee.derivePairKey')
  return engine.e2ee.derivePairKey(Buffer.isBuffer(ticket) ? ticket : Buffer.from(String(ticket ?? ''), 'base64url'), String(instanceId))
}

export function pairAad(instanceId) {
  const engine = requireEngine()
  if (typeof engine.e2ee?.pairAad !== 'function') throw new Error('共享连接引擎不可用：缺少 e2ee.pairAad')
  return engine.e2ee.pairAad(String(instanceId))
}

/** 总控订阅的控制载荷加解密复用共享包的字节原语，侧车不再自留一套。 */
export function seal(key, plain, aad) {
  const engine = requireEngine()
  if (typeof engine.e2ee?.seal !== 'function') throw new Error('共享连接引擎不可用：缺少 e2ee.seal')
  return engine.e2ee.seal(key, plain, aad)
}

export function open(key, sealed, aad) {
  const engine = requireEngine()
  if (typeof engine.e2ee?.open !== 'function') throw new Error('共享连接引擎不可用：缺少 e2ee.open')
  return engine.e2ee.open(key, sealed, aad)
}

/** @param {string|object} textOrObject dshcomputer 邀请串或已解析对象 */
export function parseInvitation(textOrObject) {
  return requireEngineFn('parseInvitation')(textOrObject)
}

/**
 * 走共享包向邀请里的线路配对。第二参数沿用旧调用位置，只取 name/timeoutMs/routes/deviceId；
 * 旧通道对象不再参与握手，避免侧车另起一套协议。
 * @returns {Promise<object>} 共享包 binding 加一张邀请票据，供 binding-store.upsertFromPairing 落盘
 */
export async function pair(invitation, options = {}) {
  const pairComputer = requireEngineFn('pairComputer')
  const opts = options && typeof options === 'object' ? options : {}
  const binding = await pairComputer(invitation, {
    ...(opts.name ? { name: opts.name } : { name: invitation?.name }),
    ...(Number.isFinite(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
    ...(Array.isArray(opts.routes) && opts.routes.length ? { routes: opts.routes } : {}),
    ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
  })
  return {
    ...binding,
    name: binding.name || invitation?.name || binding.instanceId,
    ticket: invitation?.ticket,
    routes: Array.isArray(binding.routes) && binding.routes.length ? binding.routes : invitation?.routes ?? [],
  }
}

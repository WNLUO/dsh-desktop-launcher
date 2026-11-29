/**
 * 文件用途：本机回环入口；委托共享连接引擎的 createLocalGateway，按设备登记网关生命周期。
 *
 * 一次性入口、303 设 cookie、认证、请求转换、WebSocket 升级、过渡页与续期全部由共享包完成；
 * 这里只把网关和本机设备号绑起来，供关闭、撤销、进程退出时统一收掉。不提供 shell、
 * 系统设置或任意文件写入，也不传画面、不注入键鼠。
 * 2026-11-29：改为薄封装，移除自造 /w/<token> 转发；factory 可注入便于自检。
 */

import { engineFn } from './pairing.js'

const gateways = new Map() // instanceId -> { gateway, instanceId, sessionId }

/**
 * 创建共享网关并登记；factory 可注入，自检时不必建真实加密网关。
 * @param {{instanceId?: string, sessionId?: string, expiresAt?: number, connect: Function,
 *          onExpire?: Function, onRenew?: Function, onError?: Function,
 *          platform?: string, preferredPort?: number}} options
 * @param {Function} [factory] createLocalGateway 的替代实现
 * @returns {{start: Function, close: Function, [key: string]: unknown}}
 */
export function openGateway(options = {}, factory) {
  const create = factory ?? engineFn(['createLocalGateway'])
  if (typeof create !== 'function') throw new Error('共享连接引擎不可用：缺少 createLocalGateway')
  const gateway = create(options)
  const instanceId = String(options.instanceId ?? '')
  if (instanceId) {
    gateways.set(instanceId, { gateway, instanceId, sessionId: String(options.sessionId ?? '') })
  }
  return gateway
}

/** 关闭某台设备对应的网关；返回是否真的关掉了一个。 */
export async function closeGateway(instanceId) {
  const key = String(instanceId ?? '')
  const record = gateways.get(key)
  if (!record) return false
  gateways.delete(key)
  await record.gateway?.close?.()
  return true
}

/** 远端撤销授权时，把登记时带同一会话号的网关一起关掉。 */
export async function revokeGatewaysForSession(sessionId) {
  const wanted = String(sessionId ?? '')
  const keys = [...gateways.entries()]
    .filter(([, record]) => record.sessionId === wanted)
    .map(([key]) => key)
  for (const key of keys) await closeGateway(key)
  return keys.length
}

export function listGateways() {
  return [...gateways.values()].map(({ instanceId, sessionId }) => ({ instanceId, sessionId }))
}

export async function closeAllGateways() {
  for (const key of [...gateways.keys()]) await closeGateway(key)
}

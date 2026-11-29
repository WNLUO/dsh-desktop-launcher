/**
 * 文件用途：侧车控制口的回环约束与纯校验函数。
 *
 * 控制口刻意只允许绑 127.0.0.1，端口默认交给系统分配，再把实际端口回给主程序。
 * 这里是纯逻辑，不建 socket、不实现协议，便于在自检里直接跑。
 */

export const CONTROL_HOST = '127.0.0.1'
export const DEFAULT_CONTROL_PORT = 0

/** 拒绝任何非回环绑定；写死常量避免日后被配置成 0.0.0.0。 */
export function assertLoopbackHost(host) {
  if (host !== CONTROL_HOST) {
    throw new Error(`控制口只能监听 ${CONTROL_HOST}，收到 ${String(host)}`)
  }
}

/** 返回给主程序的控制口监听参数；端口 0 表示由系统分配。 */
export function controlBindAddress(port = DEFAULT_CONTROL_PORT) {
  assertLoopbackHost(CONTROL_HOST)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`控制口端口无效：${String(port)}`)
  }
  return { host: CONTROL_HOST, port }
}

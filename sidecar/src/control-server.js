/**
 * 文件用途：侧车对主程序暴露的仅本机控制口骨架。
 *
 * 只监听 127.0.0.1。所有路由先返回 501，等共享包抽出来后再接；这里不做配对、
 * 不碰凭据、不启动窗口。主程序拿到系统分配的端口后才去连这个口。
 */

import http from 'node:http'
import { CONTROL_HOST, assertLoopbackHost, controlBindAddress } from './config.js'

/** 未来控制口的路由名，先列出来对接口，不代表已经实现。 */
export const CONTROL_ROUTES = Object.freeze([
  'device.list',
  'device.add',
  'device.open',
  'device.remove',
  'route.status',
])

export function createControlServer(dependencies = {}) {
  // TODO: 校验主程序带来的本地令牌；token 不写日志、不进诊断附件。
  void dependencies
  return http.createServer((request, response) => {
    // 绑定在回环上已挡住外部主机；这里只处理本机请求。
    response.writeHead(501, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: 'not_implemented', route: request.url }))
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

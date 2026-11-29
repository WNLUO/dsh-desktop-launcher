/**
 * 文件用途：侧车进程入口。装配六个模块占位并拉起仅回环控制口，不实现任何协议。
 *
 * 主程序负责启动 / 回收本进程，并从 stdout 或进程参数拿到实际控制口地址。
 * 2026-11-29：装配可用实现；共享包缺失时各模块自己走内置回退。
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BindingStore } from './binding-store.js'
import { createControlServer, listenControl } from './control-server.js'
import { closeAllSessions } from './transport.js'
import { closeAllGateways } from './local-gateway.js'
import { getRemoteEngine } from './pairing.js'

export async function startSidecar(options = {}) {
  const bindingStore = options.bindingStore ?? new BindingStore({ dir: options.dir })
  const server = createControlServer({ ...options, bindingStore })
  const address = await listenControl(server, options)

  const close = async () => {
    await closeAllGateways()
    await closeAllSessions()
    await new Promise((done) => server.close(() => done()))
  }

  return Object.assign({}, address, {
    address,
    server,
    close,
    bindingStore,
    engine: getRemoteEngine() ? 'shared' : 'fallback',
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startSidecar()
    .then((sidecar) => {
      console.log(`侧车控制口已监听 ${sidecar.address.address}:${sidecar.address.port}`)
    })
    .catch((error) => {
      console.error('侧车启动失败', error)
      process.exitCode = 1
    })
}

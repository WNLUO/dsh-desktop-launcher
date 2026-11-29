/**
 * 文件用途：侧车进程入口。装配六个模块占位并拉起仅回环控制口，不实现任何协议。
 *
 * 主程序负责启动 / 回收本进程，并从 stdout 或进程参数拿到实际控制口地址。
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BindingStore } from './binding-store.js'
import { createControlServer, listenControl } from './control-server.js'

export async function startSidecar(options = {}) {
  // TODO: 从本机凭据区加载绑定；配对模块拿到加密回包后再写回 binding store。
  // TODO: 把 pairing / router / transport / local-gateway / directory-subscription
  //       接到控制口路由上，协议实现等共享包落地后引入，不在本仓复制。
  const dependencies = { bindingStore: new BindingStore() }
  const server = createControlServer(dependencies)
  return listenControl(server, options)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startSidecar()
    .then((address) => {
      console.log(`侧车控制口已监听 ${address.address}:${address.port}`)
    })
    .catch((error) => {
      console.error('侧车启动失败', error)
      process.exitCode = 1
    })
}

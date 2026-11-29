/**
 * 文件用途：本机回环入口接口占位。
 *
 * 窗口地址只绑 127.0.0.1、一次性、十分钟有效；远端撤销授权后入口和窗口都断。
 * 这里不提供 shell、系统设置、任意文件写入，也不传画面或注入键鼠。
 */

/**
 * @param {{sessionId: string, instanceId: string}} session
 * @returns {Promise<{url: string, token: string, expiresAt: number}>}
 */
export async function openGateway(session) {
  void session
  throw new Error('openGateway 待实现')
}

export async function closeGateway(token) {
  void token
  throw new Error('closeGateway 待实现')
}

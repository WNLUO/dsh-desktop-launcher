/**
 * 文件用途：对远端建立连接与隧道会合的接口占位。
 *
 * 隧道和点对点两条通道复用随包携带的 tailcat 助手，地址由助手现场会合，不写进
 * 绑定串。加密与协议细节交给后续共享包，本轮不建立任何连接、不解密任何载荷。
 */

/**
 * @param {object} candidate 一条线路候选
 * @param {object} credentials 本机凭据区里取出的会话凭据
 * @returns {Promise<{sessionId: string}>}
 */
export async function connect(candidate, credentials) {
  void candidate
  void credentials
  throw new Error('connect 待实现')
}

export async function disconnect(sessionId) {
  void sessionId
  throw new Error('disconnect 待实现')
}

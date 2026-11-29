/**
 * 文件用途：邀请解析与配对接口占位。
 *
 * 远端生成一次性邀请（十分钟、只能用一次），粘进启动器添加。邀请里只有实例号、
 * 名字、票据和当时的线路快照，没有长期凭据。配对走加密通道；成功后远端在加密
 * 回包里额外带总控地址、总控令牌、实例历史密钥，交给 binding store 存本机凭据区。
 * 邀请格式与配对契约都不改；协议实现待抽成共享包，本轮不写。
 */

/** @param {string} text 用户粘贴的邀请串 */
export function parseInvitation(text) {
  void text
  throw new Error('parseInvitation 待实现')
}

/**
 * @param {object} invitation parseInvitation 的结果
 * @param {object} transport 已建立的加密通道
 * @returns {Promise<{instanceId: string, name: string, ticket: string, routes: unknown[],
 *                    directoryUrl: string, directoryToken: string, historyKey: string}>}
 */
export async function pair(invitation, transport) {
  void invitation
  void transport
  throw new Error('pair 待实现')
}

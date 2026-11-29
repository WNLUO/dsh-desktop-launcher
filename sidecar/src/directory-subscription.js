/**
 * 文件用途：总控应用订阅口接口占位。
 *
 * 用绑定里的实例号和令牌连总控订阅口：先收一份当前快照，之后只在线路变化或
 * 设备掉线时收更新。总控存的是密文，用历史密钥解开，得到远端上报的线路清单和
 * 健康状态，按线路种类映射成通道后合并进候选，表外的排最后。设备不在线就标离线。
 *
 * 这条腿只在启动时、换网时、以及现有线路都连不上时去问，平时不占连接；总控里
 * 没有这台设备就退回现有机制。总控不参与绑定。
 */

/**
 * @param {string} instanceId 绑定里的实例号
 * @param {string} token 配对加密回包里给的总控令牌
 * @param {(update: object) => void} onUpdate 快照或增量更新回调
 * @returns {Promise<{close: () => Promise<void>}>}
 */
export async function subscribe(instanceId, token, onUpdate) {
  void instanceId
  void token
  void onUpdate
  throw new Error('subscribe 待实现')
}

export async function closeSubscription(handle) {
  void handle
  throw new Error('closeSubscription 待实现')
}

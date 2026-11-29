/**
 * 文件用途：线路候选表与选路接口占位。
 *
 * 通道沿用现有那张表，全都要支持；邀请里的线路只是起步候选，连上后远端会回传
 * 当前线路覆盖旧快照。换网和休眠唤醒由网卡监测触发，重建隧道候选并重新探测；
 * 隧道和点对点地址由助手现场会合，不写进绑定串。总控订阅的线路映射成通道后
 * 合并进候选，表外的排最后；总控说设备不在线就直接标离线。
 */

export const CHANNEL_KINDS = Object.freeze([
  'lan',
  'ipv6',
  'relay',
  'tunnel',
  'p2p',
  'tcp',
  'cloudflare-quick',
  'third-party',
])

/** 把远端快照 / 总控订阅映射成候选，表外线路排最后。 */
export function mergeCandidates(snapshot, discovered) {
  void snapshot
  void discovered
  throw new Error('mergeCandidates 待实现')
}

/** 按策略从候选里挑出要试的线路；本轮不探测、不连接。 */
export function selectCandidates(candidates) {
  void candidates
  throw new Error('selectCandidates 待实现')
}

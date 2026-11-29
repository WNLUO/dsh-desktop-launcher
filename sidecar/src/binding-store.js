/**
 * 文件用途：绑定关系与本机凭据存储接口占位。
 *
 * 绑定关系长期留着，每次访问仍然限时、自动续。总控地址和令牌、实例历史密钥只来自
 * 配对加密回包，只写本机凭据区，不进日志和诊断附件。本轮不落盘、不加密。
 */

export class BindingStore {
  /** @returns {Promise<Array<{instanceId: string, name: string}>>} */
  async list() {
    throw new Error('BindingStore.list 待实现')
  }

  /** @returns {Promise<object>} */
  async get(instanceId) {
    void instanceId
    throw new Error('BindingStore.get 待实现')
  }

  /**
   * 只接受配对加密回包里解出的字段；邀请串本身不含长期凭据，不能从这里写。
   * @param {{instanceId: string, name: string, ticket: string, routes: unknown[],
   *          directoryUrl?: string, directoryToken?: string, historyKey?: string}} binding
   */
  async upsertFromPairing(binding) {
    void binding
    throw new Error('BindingStore.upsertFromPairing 待实现')
  }

  async remove(instanceId) {
    void instanceId
    throw new Error('BindingStore.remove 待实现')
  }
}

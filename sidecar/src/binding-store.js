/**
 * 文件用途：绑定关系与本机凭据存储接口占位。
 *
 * 绑定关系长期留着，每次访问仍然限时、自动续。总控地址和令牌、实例历史密钥只来自
 * 配对加密回包，只写本机凭据区，不进日志和诊断附件。本轮不落盘、不加密。
 * 2026-11-29：填入可用实现；绑定表与凭据区分开落盘，凭据文件 0600。
 * 2026-11-29：绑定表加 id / deviceId / connectionInfo（deviceId 是远端授权记录里的身份，
 * 开流、撤销、诊断都要它）；一次性 ticket 过期即无用，不再落盘；旧绑定缺这些字段照常读。
 */

import { mkdir, readFile, rename, unlink, writeFile, chmod } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

export const DEFAULT_BINDING_DIR = join(homedir(), '.dsh', 'launcher')

/** 环境变量可指定整块绑定目录，便于多实例与自检隔离。 */
export function resolveBindingDir(dir) {
  if (typeof dir === 'string' && dir) return dir
  return process.env.DSH_LAUNCHER_DIR || DEFAULT_BINDING_DIR
}

/** 实例号当文件名前先编码，保证不会跳出凭据目录。 */
export function credentialFileFor(instanceId) {
  return `credentials/${encodeURIComponent(instanceId)}.json`
}

async function writePrivate(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, path)
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function requireInstanceId(instanceId) {
  const value = String(instanceId ?? '').trim()
  if (!value) throw new Error('缺少实例号')
  return value
}

export class BindingStore {
  constructor(options = {}) {
    this.dir = resolveBindingDir(options.dir)
    this.indexPath = join(this.dir, 'bindings.json')
    this._ready = null
  }

  _init() {
    if (!this._ready) {
      this._ready = mkdir(this.dir, { recursive: true, mode: 0o700 })
    }
    return this._ready
  }

  async _rows() {
    await this._init()
    const rows = await readJson(this.indexPath)
    return Array.isArray(rows) ? rows : []
  }

  async _writeRows(rows) {
    await writePrivate(this.indexPath, rows)
  }

  async _credentials(instanceId) {
    await this._init()
    return readJson(join(this.dir, credentialFileFor(instanceId)))
  }

  /** @returns {Promise<Array<{instanceId: string, name: string}>>} */
  async list() {
    const rows = await this._rows()
    return rows.map(({ instanceId, name }) => ({ instanceId, name }))
  }

  /** @returns {Promise<object>} */
  async get(instanceId) {
    const id = requireInstanceId(instanceId)
    const row = (await this._rows()).find((item) => item.instanceId === id)
    if (!row) return null
    const credentials = await this._credentials(id)
    return { ...row, ...(credentials || {}) }
  }

  /**
   * 只接受配对加密回包里解出的字段；邀请串本身不含长期凭据，不能从这里写。
   * credential/deviceKey/keyId 也要落盘：后续开流握手要用；deviceId 是远端授权记录里的身份，
   * 同样必须留着。一次性 ticket 过期即无用，这里明确不存。
   * @param {{instanceId: string, name: string, id?: string, deviceId?: string,
   *          routes: unknown[], credential?: string, deviceKey?: string, keyId?: string,
   *          connectionInfo?: object,
   *          directory?: {baseUrl: string, token: string, historyKey: string}}} binding
   */
  async upsertFromPairing(binding) {
    if (!binding || typeof binding !== 'object') throw new Error('绑定数据无效')
    const instanceId = requireInstanceId(binding.instanceId)
    const routes = Array.isArray(binding.routes) ? binding.routes : []
    const now = Date.now()
    await this._init()

    const rows = await this._rows()
    const at = rows.findIndex((item) => item.instanceId === instanceId)
    const previous = at >= 0 ? rows[at] : null
    const row = {
      instanceId,
      // 本机绑定号：第一次配对生成后就固定，重配不换，供 CLI / 面板稳定引用。
      id: String(binding.id ?? previous?.id ?? randomBytes(8).toString('hex')),
      name: String(binding.name ?? previous?.name ?? instanceId),
      // 旧绑定没有 deviceId 就不硬造：读回是 undefined，调用方按「缺身份」处理。
      ...(typeof binding.deviceId === 'string' && binding.deviceId
        ? { deviceId: binding.deviceId }
        : previous?.deviceId ? { deviceId: previous.deviceId } : {}),
      routes,
      ...(binding.connectionInfo && typeof binding.connectionInfo === 'object'
        ? { connectionInfo: binding.connectionInfo }
        : previous?.connectionInfo ? { connectionInfo: previous.connectionInfo } : {}),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    if (at >= 0) rows[at] = row
    else rows.push(row)
    await this._writeRows(rows)

    const credentials = {}
    const old = await this._credentials(instanceId)
    // 开流握手的设备凭据，缺一不可；沿用旧值时不覆盖，避免重配失败把能用的凭据清掉。
    for (const field of ['credential', 'deviceKey', 'keyId']) {
      if (typeof binding[field] === 'string' && binding[field]) credentials[field] = binding[field]
      else if (old?.[field]) credentials[field] = old[field]
    }
    if (binding.directory) {
      const { baseUrl, token, historyKey } = binding.directory
      if (typeof baseUrl !== 'string' || typeof token !== 'string' || typeof historyKey !== 'string') {
        throw new Error('总控凭据字段无效')
      }
      credentials.directory = { baseUrl, token, historyKey }
    } else if (old?.directory) {
      credentials.directory = old.directory
    }
    await writePrivate(join(this.dir, credentialFileFor(instanceId)), credentials)
    return this.get(instanceId)
  }

  /** 远端回传或总控订阅拿到的新快照覆盖旧候选，不动凭据。 */
  async updateRoutes(instanceId, routes) {
    const id = requireInstanceId(instanceId)
    const rows = await this._rows()
    const row = rows.find((item) => item.instanceId === id)
    if (!row) return null
    row.routes = Array.isArray(routes) ? routes : []
    row.updatedAt = Date.now()
    await this._writeRows(rows)
    return { instanceId: id, routes: row.routes }
  }

  async remove(instanceId) {
    const id = requireInstanceId(instanceId)
    const rows = await this._rows()
    await this._writeRows(rows.filter((item) => item.instanceId !== id))
    try {
      await unlink(join(this.dir, credentialFileFor(id)))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return { ok: true }
  }
}

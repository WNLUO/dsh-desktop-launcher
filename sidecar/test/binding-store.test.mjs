/**
 * 文件用途：绑定落盘自检；只用本轮 mkdtemp 出来的临时目录，跑完即删。
 * 2026-11-29：按新字段表调整——deviceId / connectionInfo / id 落盘、一次性 ticket 不再存，
 * 并补一条「落盘后的 deviceId 能被读回」和「旧绑定缺 deviceId 照常读」的用例。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BindingStore, credentialFileFor, resolveBindingDir } from '../src/binding-store.js'

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-launcher-binding-'))
  try {
    await fn(new BindingStore({ dir }), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const binding = {
  instanceId: 'inst-1',
  name: '书房电脑',
  deviceId: 'device-9f8e7d6c',
  keyId: 'a1b2c3d4e5f60718',
  connectionInfo: { relay: 'https://relay.example', at: 123 },
  // 一次性票据过期即无用，落盘时应当丢掉。
  ticket: 'ticket-1',
  credential: 'device-cred-1',
  deviceKey: 'device-key-1',
  routes: [{ url: 'http://192.168.1.7:18787', channel: 'lan' }],
  directory: { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' },
}

test('绑定与凭据分开落盘，凭据文件权限 0600', async () => {
  await withStore(async (store, dir) => {
    await store.upsertFromPairing(binding)
    const row = await store.get('inst-1')
    assert.equal(row.name, '书房电脑')
    assert.deepEqual(row.directory, binding.directory)
    assert.equal(row.credential, binding.credential)
    assert.equal(row.deviceKey, 'device-key-1')
    assert.equal(row.keyId, 'a1b2c3d4e5f60718')
    // 一次性票据不再进凭据文件。
    assert.equal(row.ticket, undefined)

    const index = await readFile(join(dir, 'bindings.json'), 'utf8')
    assert.ok(!index.includes('dir-token'))
    assert.ok(!index.includes('history-key'))
    assert.ok(!index.includes(binding.credential))
    assert.equal((await stat(join(dir, 'bindings.json'))).mode & 0o777, 0o600)
    const credentialPath = join(dir, credentialFileFor('inst-1'))
    assert.equal((await stat(credentialPath)).mode & 0o777, 0o600)
    const credentials = JSON.parse(await readFile(credentialPath, 'utf8'))
    assert.deepEqual(Object.keys(credentials).sort(), ['credential', 'deviceKey', 'directory', 'keyId'])
  })
})

test('落盘后的 deviceId / connectionInfo / id 能被读回，重配不换本机绑定号', async () => {
  await withStore(async (store, dir) => {
    const first = await store.upsertFromPairing(binding)
    assert.equal(first.deviceId, 'device-9f8e7d6c')
    assert.deepEqual(first.connectionInfo, { relay: 'https://relay.example', at: 123 })
    assert.match(first.id, /^[0-9a-f]{16}$/)

    const reopened = new BindingStore({ dir })
    const row = await reopened.get('inst-1')
    assert.equal(row.deviceId, 'device-9f8e7d6c')
    assert.deepEqual(row.connectionInfo, { relay: 'https://relay.example', at: 123 })
    assert.equal(row.id, first.id)

    // 重配只带凭据：本机绑定号固定，deviceId 沿用上一次的有效身份。
    const again = await reopened.upsertFromPairing({ instanceId: 'inst-1', name: '书房电脑', routes: [] })
    assert.equal(again.id, first.id)
    assert.equal(again.deviceId, 'device-9f8e7d6c')
  })
})

test('旧绑定缺 deviceId / connectionInfo 照常读，不崩', async () => {
  await withStore(async (store, dir) => {
    await mkdir(join(dir, 'credentials'), { recursive: true })
    await writeFile(join(dir, 'bindings.json'), JSON.stringify([
      { instanceId: 'inst-old', name: '旧电脑', routes: [], createdAt: 1, updatedAt: 2 },
    ]))
    await writeFile(join(dir, credentialFileFor('inst-old')), JSON.stringify({
      ticket: 'legacy-ticket', credential: 'c', deviceKey: 'k', keyId: 'a1b2c3d4e5f60718',
    }))
    const row = await store.get('inst-old')
    assert.equal(row.name, '旧电脑')
    assert.equal(row.deviceId, undefined)
    assert.equal(row.connectionInfo, undefined)
    assert.equal(row.id, undefined)
    assert.equal(row.credential, 'c')
    // 旧文件里的 ticket 只是历史残留，读得出来但不会再写回去。
    await store.upsertFromPairing({ instanceId: 'inst-old', name: '旧电脑', routes: [] })
    const after = JSON.parse(await readFile(join(dir, credentialFileFor('inst-old')), 'utf8'))
    assert.equal(after.ticket, undefined)
  })
})

test('list 只给实例号和名字，remove 连凭据一起删', async () => {
  await withStore(async (store, dir) => {
    await store.upsertFromPairing(binding)
    assert.deepEqual(await store.list(), [{ instanceId: 'inst-1', name: '书房电脑' }])
    await store.remove('inst-1')
    assert.deepEqual(await store.list(), [])
    assert.equal(await store.get('inst-1'), null)
    await assert.rejects(() => stat(join(dir, credentialFileFor('inst-1'))), { code: 'ENOENT' })
  })
})

test('新快照覆盖旧候选但不动凭据，同实例再配对仍保留目录', async () => {
  await withStore(async (store) => {
    await store.upsertFromPairing(binding)
    await store.updateRoutes('inst-1', [{ url: 'http://10.0.0.9:18787', channel: 'relay' }])
    const row = await store.get('inst-1')
    assert.equal(row.routes[0].channel, 'relay')
    assert.deepEqual(row.directory, binding.directory)

    await store.upsertFromPairing({ ...binding, routes: [], directory: undefined })
    const again = await store.get('inst-1')
    assert.deepEqual(again.directory, binding.directory)
    assert.equal(again.deviceId, binding.deviceId)
  })
})

test('实例号里的特殊字符不会跳出凭据目录', () => {
  assert.equal(credentialFileFor('../etc/passwd'), 'credentials/..%2Fetc%2Fpasswd.json')
  assert.equal(resolveBindingDir('/tmp/dsh-test'), '/tmp/dsh-test')
})

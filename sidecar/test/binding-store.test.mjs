/**
 * 文件用途：绑定落盘自检；只用本轮 mkdtemp 出来的临时目录，跑完即删。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises'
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
  ticket: 'ticket-1',
  credential: 'device-cred-1',
  deviceKey: 'device-key-1',
  keyId: 'a1b2c3d4e5f60718',
  routes: [{ url: 'http://192.168.1.7:18787', channel: 'lan' }],
  directory: { baseUrl: 'https://directory.example', token: 'dir-token', historyKey: 'history-key' },
}

test('绑定与凭据分开落盘，凭据文件权限 0600', async () => {
  await withStore(async (store, dir) => {
    await store.upsertFromPairing(binding)
    const row = await store.get('inst-1')
    assert.equal(row.name, '书房电脑')
    assert.deepEqual(row.directory, binding.directory)
    assert.equal(row.ticket, 'ticket-1')
    assert.equal(row.credential, binding.credential)
    assert.equal(row.deviceKey, 'device-key-1')
    assert.equal(row.keyId, 'a1b2c3d4e5f60718')

    const index = await readFile(join(dir, 'bindings.json'), 'utf8')
    assert.ok(!index.includes('dir-token'))
    assert.ok(!index.includes('history-key'))
    assert.ok(!index.includes(binding.credential))
    assert.equal((await stat(join(dir, 'bindings.json'))).mode & 0o777, 0o600)
    const credentialPath = join(dir, credentialFileFor('inst-1'))
    assert.equal((await stat(credentialPath)).mode & 0o777, 0o600)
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
  })
})

test('实例号里的特殊字符不会跳出凭据目录', () => {
  assert.equal(credentialFileFor('../etc/passwd'), 'credentials/..%2Fetc%2Fpasswd.json')
  assert.equal(resolveBindingDir('/tmp/dsh-test'), '/tmp/dsh-test')
})

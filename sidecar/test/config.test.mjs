/**
 * 文件用途：侧车纯逻辑自检。只测回环约束与线路表常量，不建 socket、不连网络、不写盘。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTROL_HOST, assertLoopbackHost, controlBindAddress } from '../src/config.js'
import { CONTROL_ROUTES } from '../src/control-server.js'
import { CHANNEL_KINDS } from '../src/router.js'

test('控制口默认只绑回环，端口交给系统分配', () => {
  assert.deepEqual(controlBindAddress(), { host: CONTROL_HOST, port: 0 })
})

test('控制口拒绝非回环地址', () => {
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /只能监听/)
  assert.throws(() => assertLoopbackHost('::'), /只能监听/)
})

test('控制口端口必须是合法整数', () => {
  assert.deepEqual(controlBindAddress(43110), { host: CONTROL_HOST, port: 43110 })
  assert.throws(() => controlBindAddress(-1), /端口无效/)
  assert.throws(() => controlBindAddress(70000), /端口无效/)
})

test('线路表覆盖规格列出的全部通道', () => {
  // 2026-11-29：按总控契约把通道名收敛成 cloudflare / custom，旧名在选路时做别名映射。
  assert.deepEqual([...CHANNEL_KINDS], [
    'lan',
    'ipv6',
    'relay',
    'tunnel',
    'p2p',
    'tcp',
    'cloudflare',
    'custom',
  ])
})

test('控制口路由覆盖设备管理与 CLI 需要的状态 / 诊断入口', () => {
  assert.deepEqual([...CONTROL_ROUTES], [
    'status',
    'diag',
    'device.list',
    'device.add',
    'device.open',
    'device.close',
    'device.remove',
    'route.status',
  ])
})

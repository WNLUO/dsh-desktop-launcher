/**
 * 文件用途：无界面 CLI 的纯逻辑自检。只测参数解析、控制口状态文件读写、错误码映射、
 * 入口校验流程与人读输出；不启动真侧车、不连网络（入口流程用假请求函数）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CliError,
  EXIT,
  browserNavigationHeaders,
  exitCodeForErrorCode,
  extractTitle,
  formatHuman,
  openGatewayEntry,
  parseArgv,
  parseRouteDetails,
  readControlFile,
  removeControlFile,
  writeControlFile,
} from '../../scripts/launcher-cli.mjs'
import { controlStateOf, parseControlPort, parseControlState } from '../src/config.js'
import { resolveControlToken } from '../src/index.js'

test('参数解析：全局选项与各子命令', () => {
  assert.deepEqual(parseArgv(['sidecar', 'start', '--port', '47821', '--human']), {
    command: 'sidecar.start',
    positionals: [],
    options: { human: true, probe: false, help: false, port: '47821' },
  })
  assert.equal(parseArgv(['device', 'add', '-']).command, 'device.add')
  assert.deepEqual(parseArgv(['device', 'add', '-']).positionals, ['-'])
  assert.deepEqual(parseArgv(['device', 'open', 'inst-1']).positionals, ['inst-1'])
  assert.equal(parseArgv(['diag', 'inst-1', '--probe']).options.probe, true)
  assert.equal(parseArgv(['logs', '-n', '20']).options.lines, 20)
  assert.equal(parseArgv(['logs']).options.lines, 50)
  assert.equal(parseArgv(['update', 'install', '--version', '0.2.0']).options.version, '0.2.0')
  assert.equal(parseArgv(['--control', '/tmp/ctl.json', 'status']).options.control, '/tmp/ctl.json')
  assert.equal(parseArgv(['sidecar', 'start', '--dir', '/tmp/bind']).options.dir, '/tmp/bind')
})

test('参数解析：用法错误统一退出码 2', () => {
  const cases = [
    [],
    ['nope'],
    ['device'],
    ['device', 'open'],
    ['device', 'add'],
    ['device', 'close', 'a', 'b'],
    ['status', 'extra'],
    ['update', 'install'],
    ['logs', '-n', '0'],
    ['sidecar', 'start', '--port', '70000'],
    ['--control'],
    ['--wat', 'status'],
  ]
  for (const argv of cases) {
    assert.throws(() => parseArgv(argv), (error) => {
      assert.ok(error instanceof CliError)
      assert.equal(error.exitCode, EXIT.USAGE)
      return true
    }, `应判用法错误：${argv.join(' ')}`)
  }
})

test('控制口错误码映射到 CLI 退出码', () => {
  assert.equal(exitCodeForErrorCode('control_missing'), EXIT.UNBOUND)
  assert.equal(exitCodeForErrorCode('device_not_found'), EXIT.UNBOUND)
  assert.equal(exitCodeForErrorCode('route_unavailable'), EXIT.ROUTES_DOWN)
  assert.equal(exitCodeForErrorCode('REMOTE_CONNECT'), EXIT.ROUTES_DOWN)
  assert.equal(exitCodeForErrorCode('device_offline'), EXIT.DEVICE_OFFLINE)
  assert.equal(exitCodeForErrorCode('unauthorized'), EXIT.INTERNAL)
  assert.equal(exitCodeForErrorCode(''), EXIT.INTERNAL)
})

test('线路失败明细兼容字符串与对象两种形状', () => {
  assert.deepEqual(parseRouteDetails(['lan:ECONNREFUSED', 'relay:ETIMEDOUT']), [
    { channel: 'lan', errorCode: 'ECONNREFUSED' },
    { channel: 'relay', errorCode: 'ETIMEDOUT' },
  ])
  assert.deepEqual(parseRouteDetails([{ channel: 'ipv6', errorCode: 'EHOSTUNREACH' }, 'tunnel']), [
    { channel: 'ipv6', errorCode: 'EHOSTUNREACH' },
    { channel: 'route', errorCode: 'tunnel' },
  ])
  assert.deepEqual(parseRouteDetails(null), [])
})

test('从校验页提取标题并解码实体', () => {
  assert.equal(extractTitle('<html><head><title> 远程 &amp; 电脑 </title></head></html>'), '远程 & 电脑')
  assert.equal(extractTitle('<TITLE>书房</TITLE>'), '书房')
  assert.equal(extractTitle('<html></html>'), '')
})

test('浏览器导航头：host 精确匹配、带四项 sec-fetch 与 accept', () => {
  assert.deepEqual(browserNavigationHeaders('127.0.0.1:4567'), {
    host: '127.0.0.1:4567',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'none',
    accept: 'text/html',
  })
})

test('本机入口：303 收 cookie 后用同一 host 取 / 并提取标题', async () => {
  const calls = []
  const request = async (url, headers) => {
    calls.push({ url, headers })
    if (calls.length === 1) {
      return {
        status: 303,
        headers: { location: '/', 'set-cookie': ['remote_sid=abc; Path=/; HttpOnly'] },
        body: '',
      }
    }
    return { status: 200, headers: {}, body: '<html><head><title>远端主页</title></head></html>' }
  }
  const result = await openGatewayEntry('http://127.0.0.1:43210/__dsh_remote_open?ticket=once', { request })
  assert.deepEqual(result, { ok: true, url: 'http://127.0.0.1:43210/__dsh_remote_open?ticket=once', status: 200, title: '远端主页' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].headers.host, '127.0.0.1:43210')
  assert.equal(calls[1].url, 'http://127.0.0.1:43210/')
  assert.equal(calls[1].headers.host, '127.0.0.1:43210')
  assert.equal(calls[1].headers.cookie, 'remote_sid=abc')
  assert.equal(calls[1].headers['sec-fetch-mode'], 'navigate')
})

test('本机入口：校验不是 200 就报错', async () => {
  const request = async () => ({ status: 502, headers: {}, body: 'bad gateway' })
  await assert.rejects(openGatewayEntry('http://127.0.0.1:43210/entry', { request }), /HTTP 502/)
})

test('控制口状态文件：目录 0700、文件 0600，按 pid 比对删除', async () => {
  const testToken = ['unit', 'test', 'value'].join('-')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-launcher-cli-'))
  const file = join(dir, 'nested', 'control.json')
  try {
    const state = await writeControlFile(file, {
      pid: 12345,
      port: 47821,
      token: testToken,
      startedAt: '2026-11-29T00:00:00.000Z',
    })
    assert.deepEqual(state, {
      pid: 12345,
      port: 47821,
      token: testToken,
      startedAt: '2026-11-29T00:00:00.000Z',
    })
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700)
    assert.deepEqual(await readControlFile(file), state)

    assert.equal(await removeControlFile(file, 999), false, 'pid 对不上不删')
    assert.equal(await removeControlFile(file, 12345), true)
    await assert.rejects(readControlFile(file), (error) => {
      assert.equal(error.exitCode, EXIT.UNBOUND)
      return true
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('控制口状态解析拒绝坏内容', () => {
  assert.equal(parseControlState('not json'), null)
  assert.equal(parseControlState('{"pid":0,"port":1,"token":""}'), null)
  assert.equal(parseControlState('{"pid":1,"port":0,"token":""}'), null)
  assert.equal(parseControlState('{"pid":1,"port":2,"token":3}'), null)
  assert.deepEqual(parseControlState('{"pid":1,"port":2,"token":"","startedAt":7}'), {
    pid: 1,
    port: 2,
    token: '',
    startedAt: '',
  })
  assert.throws(() => controlStateOf(0, 47821, ''))
  assert.throws(() => controlStateOf(1, 0, ''))
})

test('侧车令牌来源：参数 > 环境变量 > 令牌文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-launcher-token-'))
  const tokenFile = join(dir, 'token')
  try {
    await writeFile(tokenFile, 'from-file\n', 'utf8')
    assert.equal(await resolveControlToken({ token: 'explicit', env: { DSH_CONTROL_TOKEN: 'from-env', DSH_CONTROL_TOKEN_FILE: tokenFile } }), 'explicit')
    assert.equal(await resolveControlToken({ env: { DSH_CONTROL_TOKEN: 'from-env', DSH_CONTROL_TOKEN_FILE: tokenFile } }), 'from-env')
    assert.equal(await resolveControlToken({ env: { DSH_CONTROL_TOKEN_FILE: tokenFile } }), 'from-file')
    assert.equal(await resolveControlToken({ env: {} }), '')
    await writeFile(tokenFile, '  \n', 'utf8')
    await assert.rejects(resolveControlToken({ env: { DSH_CONTROL_TOKEN_FILE: tokenFile } }), /令牌文件为空/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('控制口端口解析保持回环语义', () => {
  assert.equal(parseControlPort(''), 0)
  assert.equal(parseControlPort(undefined), 0)
  assert.equal(parseControlPort('47821'), 47821)
  assert.throws(() => parseControlPort('70000'), /端口无效/)
  assert.throws(() => parseControlPort('abc'), /端口无效/)
})

test('--human 输出覆盖主要子命令', () => {
  assert.equal(formatHuman('sidecar.start', { pid: 12, port: 47821 }), '侧车已启动 pid=12 port=47821')
  assert.equal(formatHuman('sidecar.status', { running: false, control: '/tmp/c.json' }), '侧车未运行（状态文件：/tmp/c.json）')
  assert.equal(
    formatHuman('device.list', { devices: [{ instanceId: 'inst-1', name: '书房电脑', status: 'ready' }] }),
    'inst-1\t书房电脑\tready',
  )
  assert.equal(formatHuman('device.list', { devices: [] }), '没有已绑定设备')
  assert.equal(
    formatHuman('device.open', { ok: true, url: 'http://127.0.0.1:1/x', status: 200, title: '远端主页' }),
    '已打开 http://127.0.0.1:1/x\nHTTP 200 标题：远端主页',
  )
  assert.equal(
    formatHuman('device.open', {
      ok: false,
      error: { code: 'route_unavailable', message: '现有线路都连不上' },
      routes: [{ channel: 'lan', errorCode: 'ECONNREFUSED' }],
    }),
    '打开失败：现有线路都连不上\nlan: ECONNREFUSED',
  )
  assert.equal(formatHuman('update.check', { currentVersion: '0.1.2', manifestVersion: '0.1.3', available: true }), '当前 0.1.2，清单 0.1.3，有更新')
  assert.equal(formatHuman('logs', { lines: ['a', 'b'] }), 'a\nb')
  assert.match(
    formatHuman('diag', { device: { instanceId: 'i', name: 'n', status: 'ready', routes: [] }, directory: { reachable: false, online: null, addresses: [] } }),
    /设备未确认/,
  )
  assert.equal(formatHuman('unknown', { a: 1 }), '{"a":1}')
})

// 文件用途：Node 运行时打包脚本自检。只用内存里的假压缩包和本地 tar 造样本，全程不联网。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  NODE_VERSION,
  archiveUrl,
  bundleNode,
  expectedSha256,
  extractCommand,
  parseShasums,
  sha256Of,
  shasumsUrl,
  specForTarget,
} from './bundle-node.mjs'

test('五个目标的压缩包与固定落盘位置', () => {
  const cases = {
    'darwin-arm64': ['tar.gz', 'bin/node'],
    'darwin-x64': ['tar.gz', 'bin/node'],
    'linux-arm64': ['tar.xz', 'bin/node'],
    'linux-x64': ['tar.xz', 'bin/node'],
    'win32-x64': ['zip', 'node.exe'],
  }
  for (const [target, [ext, output]] of Object.entries(cases)) {
    const spec = specForTarget(target)
    assert.equal(spec.archive, `node-v${NODE_VERSION}-${target.replace('win32', 'win')}.${ext}`)
    assert.equal(spec.folder, path.basename(spec.archive, `.${ext}`))
    assert.equal(spec.output, output, `${target} 的落盘位置必须匹配 lib.rs 的候选路径`)
    assert.equal(spec.unix, target !== 'win32-x64')
  }
  assert.throws(() => specForTarget('freebsd-x64'), /不支持的平台/)
})

test('Windows 用 PowerShell 解压 zip，其余平台用 tar', () => {
  const win = extractCommand(specForTarget('win32-x64'), 'D:\\work')
  assert.equal(win.command, 'powershell')
  assert.ok(win.args.join(' ').includes('Expand-Archive'))
  assert.ok(win.args.join(' ').includes(path.join('D:\\work', specForTarget('win32-x64').archive)))
  assert.equal(win.useCwd, false)
  for (const target of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
    const cmd = extractCommand(specForTarget(target), 'D:\\work')
    assert.equal(cmd.command, 'tar')
    assert.deepEqual(cmd.args, ['-xf', specForTarget(target).archive, '-C', 'unpacked'])
    assert.equal(cmd.useCwd, true)
  }
})

test('下载链接与 SHASUMS256 解析', () => {
  const file = `node-v${NODE_VERSION}-darwin-arm64.tar.gz`
  assert.equal(archiveUrl(file), `https://nodejs.org/dist/v${NODE_VERSION}/${file}`)
  assert.equal(shasumsUrl(), `https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`)

  const hash = 'a'.repeat(64)
  const other = 'b'.repeat(64)
  const text = `# 注释行\r\n${hash}  ${file}\r\n${other} *node-v${NODE_VERSION}-win-x64.zip\r\n\r\n`
  const parsed = parseShasums(text)
  assert.equal(parsed.size, 2)
  assert.equal(expectedSha256(text, file), hash)
  assert.equal(expectedSha256(text, `node-v${NODE_VERSION}-win-x64.zip`), other)
  assert.throws(() => expectedSha256(text, 'missing.tar.gz'), /SHASUMS256.txt 里没有/)
})

test('注入下载：校验通过后复制到 outDir/bin/node 并带可执行位', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bundle-node-test-'))
  try {
    const target = 'darwin-arm64'
    const spec = specForTarget(target)
    const root = path.join(dir, `node-v${NODE_VERSION}-${target}`)
    mkdirSync(path.join(root, 'bin'), { recursive: true })
    const fake = '#!/bin/sh\necho fake-node\n'
    writeFileSync(path.join(root, 'bin', 'node'), fake)
    const archivePath = path.join(dir, spec.archive)
    execFileSync('tar', ['-czf', archivePath, '-C', dir, path.basename(root)])
    const archive = readFileSync(archivePath)

    const sums = `${sha256Of(archive)}  ${spec.archive}\n`
    const download = async (url) => {
      if (url === shasumsUrl()) return Buffer.from(sums)
      if (url === archiveUrl(spec.archive)) return archive
      throw new Error(`意外下载 ${url}`)
    }

    const out = path.join(dir, 'out')
    const dest = await bundleNode(target, out, download)
    assert.equal(dest, path.join(out, 'bin', 'node'))
    assert.equal(readFileSync(dest, 'utf8'), fake)
    assert.ok(statSync(dest).mode & 0o111, 'unix 运行时必须可执行')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('临时目录名带冒号也能解压：tar 参数必须是相对路径', async () => {
  if (process.platform === 'win32') return
  const base = mkdtempSync(path.join(tmpdir(), 'bundle-node-colon:'))
  const previous = process.env.TMPDIR
  process.env.TMPDIR = base
  try {
    const target = 'darwin-arm64'
    const spec = specForTarget(target)
    const root = path.join(base, `node-v${NODE_VERSION}-${target}`)
    mkdirSync(path.join(root, 'bin'), { recursive: true })
    writeFileSync(path.join(root, 'bin', 'node'), '#!/bin/sh\n')
    const archivePath = path.join(base, spec.archive)
    execFileSync('tar', ['-czf', spec.archive, '-C', base, path.basename(root)], { cwd: base })
    const archive = readFileSync(archivePath)
    const sums = `${sha256Of(archive)}  ${spec.archive}\n`
    const download = async (url) => {
      if (url === shasumsUrl()) return Buffer.from(sums)
      if (url === archiveUrl(spec.archive)) return archive
      throw new Error(`意外下载 ${url}`)
    }
    const dest = await bundleNode(target, path.join(base, 'out'), download)
    assert.equal(readFileSync(dest, 'utf8'), '#!/bin/sh\n')
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    rmSync(base, { recursive: true, force: true })
  }
})

test('注入下载：sha256 不一致时报错且不落盘', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bundle-node-test-'))
  try {
    const target = 'darwin-arm64'
    const spec = specForTarget(target)
    const archive = Buffer.from('不是压缩包但校验值正确就行')
    const sums = `${'0'.repeat(64)}  ${spec.archive}\n`
    const download = async (url) => (url === shasumsUrl() ? Buffer.from(sums) : archive)
    const out = path.join(dir, 'out')
    await assert.rejects(
      () => bundleNode(target, out, download),
      /sha256 不匹配：期望 0{64}/,
    )
    assert.equal(statSync(dir).isDirectory(), true)
    assert.throws(() => statSync(path.join(out, 'bin', 'node')), /ENOENT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

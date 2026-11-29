/**
 * 文件用途：更新签名自检。测试用临时生成的 Ed25519 密钥对，不把私钥写进仓；
 * 网络与落盘全部用假体或已存在的源码文件，不建 socket、不装包。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  UPDATE_PUBLIC_KEY,
  canonicalManifestJson,
  verifyManifestSignature,
} from '../src/update-key.js'
import { createEd25519Verifier, createUpdater, performUpdate } from '../src/updater.js'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicPem = publicKey.export({ type: 'spki', format: 'pem' })

function signed(manifest) {
  const value = cryptoSign(null, Buffer.from(canonicalManifestJson(manifest), 'utf8'), privateKey).toString('base64')
  return { ...manifest, signature: { algorithm: 'Ed25519', value } }
}

const file = fileURLToPath(new URL('../src/updater.js', import.meta.url))
const bytes = readFileSync(file)
const digest = createHash('sha256').update(bytes).digest('hex')
const asset = { path: 'linux-x64/app.deb', sha256: digest, size: bytes.length }
const base = {
  version: '0.2.0',
  generatedAt: '2026-01-01T00:00:00.000Z',
  assets: { [asset.path]: { sha256: digest, size: bytes.length } },
}

test('固定公钥是 Ed25519 SPKI，规范化 JSON 去掉签名并递归排序', () => {
  assert.equal(UPDATE_PUBLIC_KEY.split('\n')[0], '-----BEGIN PUBLIC KEY-----')
  assert.equal(UPDATE_PUBLIC_KEY.split('\n')[1], 'MCowBQYDK2VwAyEALUFDF7/WhiuqO+6OfSIEJK1mkjBdQ2eKYeScVFyusTI=')
  assert.equal(UPDATE_PUBLIC_KEY.trim().split('\n').at(-1), '-----END PUBLIC KEY-----')
  const manifest = signed({ z: 1, a: { d: 2, b: 3 } })
  assert.equal(canonicalManifestJson(manifest), '{"a":{"b":3,"d":2},"z":1}')
})

test('正确签名：验签器与纯验签函数都通过', async () => {
  const manifest = signed(base)
  assert.equal(verifyManifestSignature(manifest, publicPem), true)
  assert.equal(await createEd25519Verifier(publicPem)({ manifest, asset, file }), true)
})

test('notes / appName / assetBaseUrl 都进签名载荷，改 notes 后验签失败', async () => {
  const manifest = signed({
    ...base,
    notes: '本次更新修复若干问题',
    appName: 'DSH Launcher',
    assetBaseUrl: 'https://example.test/release',
  })
  assert.equal(verifyManifestSignature(manifest, publicPem), true)
  assert.match(canonicalManifestJson(manifest), /"notes":"本次更新修复若干问题"/)
  const tampered = { ...manifest, notes: '改过的更新说明' }
  assert.equal(verifyManifestSignature(tampered, publicPem), false)
  assert.equal(await createEd25519Verifier(publicPem)({ manifest: tampered, asset, file }), false)
})

test('改清单字段后签名失效', async () => {
  const manifest = signed(base)
  manifest.version = '0.3.0'
  assert.equal(verifyManifestSignature(manifest, publicPem), false)
  assert.equal(await createEd25519Verifier(publicPem)({ manifest, asset, file }), false)
})

test('签名值被改后失败', async () => {
  const manifest = signed(base)
  const value = manifest.signature.value
  manifest.signature.value = (value[0] === 'A' ? 'B' : 'A') + value.slice(1)
  assert.equal(verifyManifestSignature(manifest, publicPem), false)
  assert.equal(await createEd25519Verifier(publicPem)({ manifest, asset, file }), false)
})

test('算法不是 Ed25519 一律失败', () => {
  const manifest = signed(base)
  manifest.signature.algorithm = 'RSA-SHA256'
  assert.equal(verifyManifestSignature(manifest, publicPem), false)
  assert.equal(verifyManifestSignature(manifest), false)
})

test('文件 sha 不符时即使清单签名正确也拒绝', async () => {
  const manifest = signed(base)
  const wrong = { ...asset, sha256: '0'.repeat(64) }
  assert.equal(await createEd25519Verifier(publicPem)({ manifest, asset: wrong, file }), false)
})

test('公钥不匹配时默认验签器拒绝测试密钥签的清单', async () => {
  const manifest = signed(base)
  assert.equal(await createEd25519Verifier()({ manifest, asset, file }), false)
})

test('无 signature 时默认验签器不挡安装', async () => {
  let installed = false
  const updater = createUpdater({
    currentVersion: '0.1.0',
    target: { platform: 'linux', arch: 'x64' },
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, destination) => destination,
    hashFile: async () => digest,
    statFile: async () => bytes.length,
    install: async () => { installed = true },
  })
  const result = await updater.update(base)
  assert.equal(result.updated, true)
  assert.equal(installed, true)
})

test('带 signature 但 performUpdate 没配验签器时拒绝安装', async () => {
  await assert.rejects(performUpdate({
    manifest: signed(base),
    currentVersion: '0.1.0',
    target: { platform: 'linux', arch: 'x64' },
    downloadDir: '/fake/updates',
    downloadAsset: async (_url, destination) => destination,
    hashFile: async () => digest,
    statFile: async () => bytes.length,
    install: async () => { throw new Error('不该安装') },
  }), /未配置验签器/)
})

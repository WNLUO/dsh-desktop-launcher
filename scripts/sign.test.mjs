/**
 * 文件用途：签名脚本自检。临时密钥对只在内存里生成，临时文件只清本测试自己建的目录。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { signManifest } from './sign.mjs'
import { verifyManifestSignature } from '../sidecar/src/update-key.js'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const script = fileURLToPath(new URL('./sign.mjs', import.meta.url))
const manifest = { version: '0.2.0', assets: { 'linux-x64/app.deb': { sha256: 'a'.repeat(64), size: 12 } } }

test('签名可验、幂等，改清单后失效', () => {
  const once = signManifest(manifest, privatePem)
  const twice = signManifest(once, privatePem)
  assert.equal(once.signature.algorithm, 'Ed25519')
  assert.deepEqual(twice, once)
  assert.equal(verifyManifestSignature(once, publicPem), true)
  assert.equal(verifyManifestSignature({ ...once, version: '0.3.0' }, publicPem), false)
})

test('命令行签完能 --check，篡改后 --check 失败；私钥可走环境变量', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-sign-'))
  try {
    const file = path.join(dir, 'launcher-manifest.json')
    const keyFile = path.join(dir, 'private.pem')
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
    writeFileSync(keyFile, privatePem)

    execFileSync(process.execPath, [script, 'sign', file, keyFile])
    const signed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(verifyManifestSignature(signed, publicPem), true)
    execFileSync(process.execPath, [script, '--check', file], {
      env: { ...process.env, LAUNCHER_UPDATE_PUBLIC_KEY: publicPem.replace(/\n/g, '\\n') },
    })

    signed.version = '0.3.0'
    writeFileSync(file, JSON.stringify(signed, null, 2) + '\n')
    const checkEnv = { ...process.env, LAUNCHER_UPDATE_PUBLIC_KEY: publicPem.replace(/\n/g, '\\n') }
    assert.throws(() => execFileSync(process.execPath, [script, '--check', file], { env: checkEnv, stdio: 'ignore' }))

    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
    const env = { ...process.env, LAUNCHER_SIGNING_KEY: privatePem.replace(/\n/g, '\\n') }
    execFileSync(process.execPath, [script, 'sign', file], { env })
    assert.equal(verifyManifestSignature(JSON.parse(readFileSync(file, 'utf8')), publicPem), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

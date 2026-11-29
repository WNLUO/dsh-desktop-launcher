/**
 * 文件用途：给 launcher-manifest.json 签 Ed25519 / 校验签名。私钥来自参数路径或
 * LAUNCHER_SIGNING_KEY 环境变量（PEM 的换行可写成 \n），不进仓、不写日志。
 * --check 默认用内置公钥，LAUNCHER_UPDATE_PUBLIC_KEY 仅供自检时替换公钥。
 * 签名载荷与 sidecar 验签方共用 update-key.js 的规范化规则，重复签结果不变。
 */

import { createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canonicalManifestJson,
  normalizePem,
  verifyManifestSignature,
} from '../sidecar/src/update-key.js'

/** 去掉旧 signature 后重签；签名覆盖除 signature 外的整份清单。 */
export function signManifest(manifest, privateKeyPem) {
  const key = createPrivateKey(normalizePem(privateKeyPem))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('签名私钥必须是 Ed25519')
  const unsigned = { ...manifest }
  delete unsigned.signature
  const value = sign(null, Buffer.from(canonicalManifestJson(unsigned), 'utf8'), key).toString('base64')
  return { ...unsigned, signature: { algorithm: 'Ed25519', value } }
}

function privateKeyFrom(argument) {
  if (argument && existsSync(argument)) return readFileSync(argument, 'utf8')
  if (argument) return argument
  if (process.env.LAUNCHER_SIGNING_KEY) return process.env.LAUNCHER_SIGNING_KEY
  throw new Error('用法：node scripts/sign.mjs sign <manifest.json> <私钥PEM路径>，或设置 LAUNCHER_SIGNING_KEY')
}

function main(args) {
  const [command, ...rest] = args
  if (command === '--check' || command === 'check') {
    const file = rest[0]
    if (!file) throw new Error('用法：node scripts/sign.mjs --check <manifest.json>')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const override = process.env.LAUNCHER_UPDATE_PUBLIC_KEY
    const valid = verifyManifestSignature(
      manifest,
      override ? normalizePem(override) : undefined,
    )
    console.log(valid ? '签名有效' : '未签名或签名无效')
    if (!valid) process.exitCode = 1
    return
  }
  if (command === 'sign') {
    const file = rest[0]
    if (!file) throw new Error('用法：node scripts/sign.mjs sign <manifest.json> [私钥PEM路径]')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const signed = signManifest(manifest, privateKeyFrom(rest[1]))
    writeFileSync(file, JSON.stringify(signed, null, 2) + '\n')
    console.log(`已签名：${path.basename(file)}`)
    return
  }
  throw new Error('用法：node scripts/sign.mjs sign <manifest.json> [私钥PEM路径] | --check <manifest.json>')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}

/**
 * 文件用途：启动器更新的固定 Ed25519 公钥，以及签名双方共用的规范化 JSON 与验签函数。
 * 私钥不进仓；这里只放客户端公钥和可复现的载荷序列化规则。
 */

import { createPublicKey, verify } from 'node:crypto'

export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEALUFDF7/WhiuqO+6OfSIEJK1mkjBdQ2eKYeScVFyusTI=
-----END PUBLIC KEY-----
`

/** 环境变量里的 PEM 允许把换行写成 \n；统一成标准带尾换行的 PEM。 */
export function normalizePem(text) {
  return String(text).replace(/\\n/g, '\n').trim() + '\n'
}

/** 递归按 key 排序、无多余空白；数组顺序保留，签名方与验签方必须共用这一份。 */
export function canonicalize(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`
}

/** 签名载荷是去掉 signature 字段后的清单规范化 JSON；notes 等新增字段自动纳入签名。 */
export function canonicalManifestJson(manifest) {
  const unsigned = { ...manifest }
  delete unsigned.signature
  return canonicalize(unsigned)
}

/** 只验清单签名，不读文件；返回 false 而不抛异常。 */
export function verifyManifestSignature(manifest, publicKey = UPDATE_PUBLIC_KEY) {
  const signature = manifest?.signature
  if (!signature || signature.algorithm !== 'Ed25519' || typeof signature.value !== 'string') {
    return false
  }
  try {
    const key = createPublicKey(normalizePem(publicKey))
    if (key.asymmetricKeyType !== 'ed25519') return false
    return verify(
      null,
      Buffer.from(canonicalManifestJson(manifest), 'utf8'),
      key,
      Buffer.from(signature.value, 'base64'),
    )
  } catch {
    return false
  }
}

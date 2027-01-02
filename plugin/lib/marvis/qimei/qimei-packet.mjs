import { createCipheriv, createPublicKey } from "node:crypto"
import { computeSignature } from "./qimei-sign.mjs"

const INT64_MAX = (1n << 63n) - 1n

function modPow(base, exp, mod) {
  let result = 1n
  let b = base % mod
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod
    b = (b * b) % mod
    e >>= 1n
  }
  return result
}

function escapeValue(buf) {
  const out = []
  for (const byte of buf) {
    if (byte === 0x5c) out.push(0x5c, 0x5c)
    else if (byte === 0x22) out.push(0x5c, 0x22)
    else if (byte === 0x2f) out.push(0x5c, 0x2f)
    else out.push(byte)
  }
  return Buffer.from(out)
}

function serializeMap(map) {
  const keys = Object.keys(map).sort()
  const parts = keys.map((k) => {
    const name = Buffer.from(k, "ascii")
    const value = escapeValue(map[k])
    return Buffer.concat([
      Buffer.from('"'), name, Buffer.from('":"'), value, Buffer.from('"'),
    ])
  })
  return Buffer.concat([Buffer.from("{"), ...parts.flatMap((p, i) => i ? [Buffer.from(","), p] : [p]), Buffer.from("}")])
}

export function encodePacket(innerFrame, opts) {
  const { appKey, rsaPublicKeyPem, key, iv, nonce, signing, rsaPadding } = opts
  if (!Buffer.isBuffer(innerFrame)) throw new Error("innerFrame 需要 Buffer")
  if (key.length !== 16 || iv.length !== 16 || nonce.length !== 8) {
    throw new Error("key/iv 需要 16 字节，nonce 需要 8 字节")
  }
  if (rsaPadding.length !== 221 || rsaPadding.includes(0)) {
    throw new Error("rsaPadding 必须是 221 个非零字节")
  }
  const ts = BigInt(opts.timestampMs)
  const ticks = BigInt(opts.ticks100ns)
  if (ts < 0n || ts > INT64_MAX || ticks < 0n || ticks > INT64_MAX) {
    throw new Error("时钟超出 int64 范围")
  }

  const pub = createPublicKey(rsaPublicKeyPem)
  const jwk = pub.export({ format: "jwk" })
  const n = BigInt("0x" + Buffer.from(jwk.n, "base64url").toString("hex"))
  const e = BigInt("0x" + Buffer.from(jwk.e, "base64url").toString("hex"))

  const encodedKey = Buffer.concat([
    Buffer.from([0x00, 0x02]), rsaPadding, Buffer.from([0x00]), key, iv,
  ])
  const message = BigInt("0x" + encodedKey.toString("hex"))
  const encrypted = modPow(message, e, n)
  const encryptedKey = Buffer.from(encrypted.toString(16).padStart(512, "0"), "hex")
  const keyBase64 = encryptedKey.toString("base64")

  const padLen = 16 - (innerFrame.length % 16) || 16
  const padded = Buffer.concat([innerFrame, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv("aes-128-cbc", key, iv)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()])
  const paramsBase64 = ciphertext.toString("base64")

  const timestamp = Buffer.from(String(opts.timestampMs), "ascii")
  const nonceHex = Buffer.from(nonce.toString("hex"), "ascii")
  const material = Buffer.concat([
    Buffer.from("1"), Buffer.from(keyBase64, "ascii"),
    Buffer.from(paramsBase64, "ascii"), timestamp, nonceHex,
  ])
  const signature = computeSignature(material, ticks, signing)
  const signatureBuf = Buffer.from(signature, "ascii")

  const extension = serializeMap({ app_key: appKey })
  return serializeMap({
    cpt: Buffer.from("1"),
    ext: extension,
    ky: Buffer.from(keyBase64, "ascii"),
    nn: nonceHex,
    pms: Buffer.from(paramsBase64, "ascii"),
    sn: signatureBuf,
    tm: timestamp,
  })
}

export { serializeMap, escapeValue }

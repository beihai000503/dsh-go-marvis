import { createCipheriv } from "node:crypto"

export const INNER_IV = Buffer.from("B8221969C27A8019D533B139ADE71BCC", "hex")
export const FALLBACK_INNER_KEY = Buffer.from("FF802003F67F55BE8B535A97B01B459D", "hex")

const SDK_VERSION = Buffer.from("5.1.4.2", "ascii")
const UINT32_MAX = 0xffffffffn
const UINT64_MAX = (1n << 64n) - 1n
const MAX_PROTOBUF_BYTES = 1 << 20

function appendVarint(out, value) {
  let v = BigInt(value)
  if (v < 0n) v &= UINT64_MAX
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function appendBytesField(out, number, value) {
  appendVarint(out, number << 3 | 2)
  appendVarint(out, value.length)
  for (const b of value) out.push(b)
}

export function encodeHeader(fields) {
  const keys = Object.keys(fields).map(Number)
  if (keys.length !== 13) throw new Error("header 需要正好 13 个字段")
  for (const n of keys) {
    if (!Number.isInteger(n) || n < 1 || n > 13) throw new Error("header 字段号必须是 1..13")
  }
  if (fields[3] !== 3) throw new Error("header field 3 必须是 3")
  if (!Buffer.isBuffer(fields[5]) || !fields[5].equals(SDK_VERSION)) {
    throw new Error("header field 5 必须是 5.1.4.2")
  }

  const out = []
  for (let n = 1; n <= 13; n += 1) {
    const value = fields[n]
    if (n === 1 || n === 3 || n === 13) {
      if (!Number.isInteger(value)) throw new Error(`header field ${n} 需要整数`)
      appendVarint(out, n << 3)
      appendVarint(out, value)
    } else {
      if (!Buffer.isBuffer(value)) throw new Error(`header field ${n} 需要 Buffer`)
      appendBytesField(out, n, value)
    }
  }
  if (out.length > MAX_PROTOBUF_BYTES) throw new Error("header 超出 protobuf 预算")
  return Buffer.from(out)
}

export function encodeDevicePayload(fields) {
  const isUint32 = (n) => n === 49 || n === 53
  const valid = (n) => (n >= 1 && n <= 57 && n !== 31 && n !== 52)
  const numbers = Object.keys(fields).map(Number).sort((a, b) => a - b)
  for (const n of numbers) {
    if (!Number.isInteger(n) || !valid(n)) throw new Error(`device 字段号非法: ${n}`)
  }

  const out = []
  for (const n of numbers) {
    const value = fields[n]
    if (isUint32(n)) {
      if (!Number.isInteger(value) || value < 0 || BigInt(value) > UINT32_MAX) {
        throw new Error(`device field ${n} 需要 uint32`)
      }
      appendVarint(out, n << 3)
      appendVarint(out, value)
    } else {
      if (!Buffer.isBuffer(value)) throw new Error(`device field ${n} 需要 Buffer`)
      if (value.length === 0) continue
      const cut = value.indexOf(0)
      appendBytesField(out, n, cut < 0 ? value : value.subarray(0, cut))
    }
  }
  if (out.length > MAX_PROTOBUF_BYTES) throw new Error("device payload 超出 protobuf 预算")
  return Buffer.from(out)
}

export function encodeInnerFrame(header, body, { version, key }) {
  if (!Buffer.isBuffer(header) || !Buffer.isBuffer(body)) throw new Error("header/body 需要 Buffer")
  if (!Number.isInteger(version) || version < 0) throw new Error("version 需要 uint32")
  if (!Buffer.isBuffer(key) || key.length !== 16) throw new Error("inner key 需要 16 字节")

  const outer = []
  appendBytesField(outer, 1, header)
  appendBytesField(outer, 2, body)
  if (outer.length > MAX_PROTOBUF_BYTES) throw new Error("inner frame 超出预算")

  const padLen = 16 - (outer.length % 16)
  const padded = Buffer.concat([Buffer.from(outer), Buffer.alloc(padLen, padLen)])

  const cipher = createCipheriv("aes-128-cbc", key, INNER_IV)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()])

  const prefix = Buffer.alloc(5)
  prefix[0] = 0x03
  prefix.writeUInt32BE(version, 1)
  return Buffer.concat([prefix, ciphertext])
}

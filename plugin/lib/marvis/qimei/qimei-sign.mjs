import { createHash } from "node:crypto"

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]

function rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0
}

function quarterRound(x, a, b, c, d) {
  x[a] = (x[a] + x[b]) >>> 0
  x[d] = rotl32(x[d] ^ x[a], 16)
  x[c] = (x[c] + x[d]) >>> 0
  x[b] = rotl32(x[b] ^ x[c], 12)
  x[a] = (x[a] + x[b]) >>> 0
  x[d] = rotl32(x[d] ^ x[a], 8)
  x[c] = (x[c] + x[d]) >>> 0
  x[b] = rotl32(x[b] ^ x[c], 7)
}

function chachaBlock(key, counterLo, counterHi, nonceLo, nonceHi) {
  const state = new Uint32Array(16)
  state[0] = SIGMA[0]
  state[1] = SIGMA[1]
  state[2] = SIGMA[2]
  state[3] = SIGMA[3]
  for (let i = 0; i < 8; i += 1) state[4 + i] = key.readUInt32LE(i * 4)
  state[12] = counterLo >>> 0
  state[13] = counterHi >>> 0
  state[14] = nonceLo >>> 0
  state[15] = nonceHi >>> 0

  const x = new Uint32Array(state)
  for (let i = 0; i < 10; i += 1) {
    quarterRound(x, 0, 4, 8, 12)
    quarterRound(x, 1, 5, 9, 13)
    quarterRound(x, 2, 6, 10, 14)
    quarterRound(x, 3, 7, 11, 15)
    quarterRound(x, 0, 5, 10, 15)
    quarterRound(x, 1, 6, 11, 12)
    quarterRound(x, 2, 7, 8, 13)
    quarterRound(x, 3, 4, 9, 14)
  }

  const out = Buffer.alloc(64)
  for (let i = 0; i < 16; i += 1) {
    out.writeUInt32LE((x[i] + state[i]) >>> 0, i * 4)
  }
  return out
}

export function chacha20(key, nonce16, data) {
  if (key.length !== 32) throw new Error("chacha20 key 需要 32 字节")
  if (nonce16.length !== 16) throw new Error("chacha20 nonce 需要 16 字节")
  const counterLo = nonce16.readUInt32LE(0)
  const counterHi = nonce16.readUInt32LE(4)
  const nonceLo = nonce16.readUInt32LE(8)
  const nonceHi = nonce16.readUInt32LE(12)

  const out = Buffer.alloc(data.length)
  let offset = 0
  let lo = counterLo
  let hi = counterHi
  while (offset < data.length) {
    const block = chachaBlock(key, lo, hi, nonceLo, nonceHi)
    const take = Math.min(64, data.length - offset)
    for (let i = 0; i < take; i += 1) {
      out[offset + i] = data[offset + i] ^ block[i]
    }
    offset += take
    lo = (lo + 1) >>> 0
    if (lo === 0) hi = (hi + 1) >>> 0
  }
  return out
}

const DEFAULT_PREFIX = Buffer.from("B435B4069B69AD11ED309651F7DBFA2D", "hex")
const CHACHA_NONCE = Buffer.concat([Buffer.alloc(8), Buffer.from("a3a244ef7fe5a465", "hex")])
const HEADER = Buffer.from("4c438510", "hex")
const MASK_SUFFIX = Buffer.from("78563412", "hex")

function be32(value) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(Number(value) >>> 0, 0)
  return b
}

function le32(value) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(Number(value) >>> 0, 0)
  return b
}

export function computeSignature(material, ticks100ns, config) {
  if (!Buffer.isBuffer(material)) throw new Error("signing material 需要 Buffer")
  if (!config || typeof config.version !== "number") throw new Error("signing config 非法")
  const enabled = config.enabled !== false
  if (material.length === 0 || !enabled) return ""

  const first = createHash("md5").update(material).digest()

  const ticks = BigInt(ticks100ns)
  const fractionUs = Number((ticks % 10000000n) / 10n)

  const chachaKey = Buffer.concat([le32(fractionUs), Buffer.alloc(28)])
  const transformed = chacha20(chachaKey, CHACHA_NONCE, first)

  const dynamicKey = Buffer.from([
    0x28, transformed[5], 0x47, 0x2b, first[4], 0x2c, 0x4c, 0x4b,
  ])

  const prefix = config.version ? config.seed8 : DEFAULT_PREFIX
  const second = createHash("md5").update(Buffer.concat([prefix, dynamicKey])).digest()

  const mask = Buffer.concat([
    first.subarray(0, 4),
    Buffer.from([(fractionUs >>> 24) & 0xff, 0, 0, 0]),
    transformed.subarray(1, 5),
    MASK_SUFFIX,
  ])

  const obfuscated = Buffer.alloc(16)
  for (let i = 0; i < 16; i += 1) {
    obfuscated[i] = second[i] ^ dynamicKey[i & 7] ^ mask[i]
  }

  const head = Buffer.concat([
    HEADER,
    first.subarray(4, 5),
    transformed.subarray(5, 6),
    be32(fractionUs),
    obfuscated,
  ])
  const suffix = Buffer.concat([be32(config.version), config.tail4])
  return Buffer.concat([head, suffix]).toString("hex")
}

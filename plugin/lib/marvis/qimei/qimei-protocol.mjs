import { createDecipheriv } from "node:crypto"

const PRIMARY = /^[0-9A-Fa-f]{24}3000[0-9A-Fa-f]{8}$/

function readVarint(data, offset) {
  let value = 0n
  for (let i = 0; i < 10; i += 1) {
    if (offset >= data.length) throw new Error("varint 截断")
    const byte = data[offset]
    offset += 1
    if (i === 9 && byte > 1) throw new Error("varint 超过 64 位")
    value |= BigInt(byte & 0x7f) << BigInt(i * 7)
    if (byte < 0x80) {
      if (i > 0 && byte === 0) throw new Error("varint 非规范")
      return [value, offset]
    }
  }
  throw new Error("varint 超过 64 位")
}

function parseFields(plaintext) {
  const fields = {}
  let offset = 0
  while (offset < plaintext.length) {
    let tag
    ;[tag, offset] = readVarint(plaintext, offset)
    const number = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (number === 0) throw new Error("字段号非法")
    const known = number >= 1 && number <= 4
    if (known && (wireType !== 2 || fields[number] !== undefined)) {
      throw new Error("已知字段必须是唯一的 byte string")
    }
    let length
    if (wireType === 0) {
      ;[, offset] = readVarint(plaintext, offset)
      continue
    } else if (wireType === 1) {
      length = 8
    } else if (wireType === 2) {
      let raw
      ;[raw, offset] = readVarint(plaintext, offset)
      length = Number(raw)
    } else if (wireType === 5) {
      length = 4
    } else {
      throw new Error("不支持的 wire type")
    }
    if (length > plaintext.length - offset) throw new Error("字段截断")
    if (known) fields[number] = plaintext.subarray(offset, offset + length)
    offset += length
  }
  return fields
}

export function decodeResponse(response, { key, iv }) {
  if (!Buffer.isBuffer(key) || key.length !== 16) throw new Error("key 需要 16 字节")
  if (!Buffer.isBuffer(iv) || iv.length !== 16) throw new Error("iv 需要 16 字节")

  let envelope
  if (typeof response === "object" && !Buffer.isBuffer(response)) {
    envelope = response
  } else {
    const text = Buffer.isBuffer(response) ? response.toString("utf8") : String(response)
    if (!text.trim()) throw new Error("QIMEI 响应为空")
    try {
      envelope = JSON.parse(text)
    } catch {
      throw new Error(`QIMEI 响应不是 JSON: ${text.slice(0, 80)}`)
    }
  }
  if (!envelope || typeof envelope !== "object") throw new Error("响应不是 JSON 对象")
  const code = envelope.code
  if (!(code === "0" || code === 0)) throw new Error(`响应未成功: code=${code}`)
  if (typeof envelope.data !== "string") throw new Error("响应 data 必须是 Base64 文本")

  const ciphertext = Buffer.from(envelope.data, "base64")
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("密文不是完整的非空 AES 块")
  }

  const decipher = createDecipheriv("aes-128-cbc", key, iv)
  let plaintext
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error("响应解密或 padding 无效")
  }

  const fields = parseFields(plaintext)
  const primary = fields[1]
  if (!primary) throw new Error("缺少主 QIMEI 字段")
  const qimei36 = primary.toString("ascii")
  if (!PRIMARY.test(qimei36)) throw new Error("主 QIMEI 字段格式非法")
  return { qimei36, fields }
}

export { parseFields }

import { createHash, randomBytes } from "node:crypto"
import { encodeHeader, encodeDevicePayload, encodeInnerFrame, FALLBACK_INNER_KEY } from "./qimei-wire.mjs"
import { encodePacket } from "./qimei-packet.mjs"
import { decodeResponse } from "./qimei-protocol.mjs"

function normalizeMac(mac) {
  const hex = String(mac || "").replace(/[:-]/g, "").toLowerCase()
  if (!/^[0-9a-f]{12}$/.test(hex)) throw new Error(`MAC 格式非法: ${mac}`)
  if (hex === "000000000000") throw new Error("MAC 不能是全零")
  if (parseInt(hex.slice(0, 2), 16) & 1) throw new Error("MAC 必须是单播地址（首字节最低位为 0）")
  return hex
}

function validateConfig(config) {
  if (!config || typeof config !== "object") throw new Error("qimei 配置不是对象")
  for (const key of ["app_key", "app_version", "endpoint", "rsa_public_key_pem"]) {
    if (typeof config[key] !== "string" || config[key].length === 0) {
      throw new Error(`qimei 配置缺少 ${key}`)
    }
  }
  if (!config.device || typeof config.device !== "object" || Object.keys(config.device).length === 0) {
    throw new Error("qimei 配置缺少 device 字段表")
  }
  return config
}

function tokenHex(n) {
  return randomBytes(n).toString("hex")
}

function randomNonZero(count) {
  const out = Buffer.alloc(count)
  for (let i = 0; i < count; i += 1) {
    let b = 0
    while (b === 0) b = randomBytes(1)[0]
    out[i] = b
  }
  return out
}

function buildHeader(config, guid, timestampMs) {
  const header = {}
  for (let i = 1; i <= 13; i += 1) header[i] = Buffer.alloc(0)
  for (const [key, value] of Object.entries(config.header || {})) {
    header[Number(key)] = Buffer.from(String(value), "utf8")
  }
  header[1] = 1
  header[2] = Buffer.from(String(timestampMs) + tokenHex(8), "ascii")
  header[3] = 3
  header[4] = Buffer.from(config.app_key, "ascii")
  header[5] = Buffer.from("5.1.4.2", "ascii")
  header[6] = Buffer.from(config.app_version, "ascii")
  header[8] = Buffer.from(guid, "ascii")
  header[9] = Buffer.alloc(0)
  header[13] = 1
  return header
}

function buildDevice(config, mac, guid) {
  const device = {}
  for (const [key, value] of Object.entries(config.device || {})) {
    const n = Number(key)
    device[n] = (n === 49 || n === 53) ? Number(value) : Buffer.from(String(value), "utf8")
  }
  device[20] = Buffer.from(mac, "ascii")
  device[32] = Buffer.from(guid, "ascii")
  device[42] = Buffer.from("Synthetic Ethernet Adapter,6," + mac + ";", "ascii")
  return device
}

export async function generateQimei(mac, config, opts = {}) {
  validateConfig(config)

  const macHex = normalizeMac(mac)

  const guid = createHash("md5")
    .update("qimei-experimental-mac-v1:" + macHex, "ascii")
    .digest("hex")
    .toUpperCase()

  const nowNs = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n)
  const timestampMs = Number(nowNs / 1000000n)
  const ticks100ns = nowNs / 100n

  const header = buildHeader(config, guid, timestampMs)
  const device = buildDevice(config, macHex, guid)

  const innerKey = config.inner_key_hex
    ? Buffer.from(config.inner_key_hex, "hex")
    : FALLBACK_INNER_KEY
  const key = randomBytes(16)
  const iv = randomBytes(16)
  const nonce = randomBytes(8)
  const rsaPadding = randomNonZero(221)

  const inner = encodeInnerFrame(
    encodeHeader(header),
    encodeDevicePayload(device),
    { version: config.inner_version ?? 1, key: innerKey },
  )

  const signingCfg = config.signing || {}
  const body = encodePacket(inner, {
    appKey: Buffer.from(config.app_key, "ascii"),
    rsaPublicKeyPem: config.rsa_public_key_pem,
    key,
    iv,
    nonce,
    timestampMs,
    ticks100ns,
    signing: {
      version: signingCfg.version ?? 0,
      seed8: Buffer.from(signingCfg.seed8_hex || "0000000000000000", "hex"),
      tail4: Buffer.from(signingCfg.tail4_hex || "00000000", "hex"),
      enabled: signingCfg.enabled !== false,
    },
    rsaPadding,
  })

  const headers = { ...(config.headers || {}), "Accept-Encoding": "identity" }
  const response = await fetch(config.endpoint, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`QIMEI 上游 HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  return decodeResponse(text, { key, iv })
}

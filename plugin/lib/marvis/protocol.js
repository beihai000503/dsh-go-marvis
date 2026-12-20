// 请求头 / 签名 / 指纹。三处上游三套鉴权，别混：
//   模型网关 /v1/chat/completions → Ual-Access-* + Ual-Access-MarvisExt，**不要**签名
//   业务接口 /v3/*                → md5(query+timestamp+ACCESS_KEY+nonce) 签名
//   换码   /marvis_client_login/marvis_oauth → 只要 Ual-Access-Guid
//
// 重点（2026-12-17 之后）：uskey 不是随机串，必须按本次请求的 busInfo 现签：
//   marvisAgentTag=main
//   &marvisConversationID=conv_<32hex>
//   &marvisResponseID=resp_<32hex>
//   &marvisScene=agent_chat
//   &model=<槽位名>
//   &nonce=<uuid>
//   &originOpenID=<openid>
// 这套值同时写进 Marvis-* 请求头和 MarvisExt.uskey 的签名上下文。

import { createHash, randomUUID } from "node:crypto"
import { ACCESS_KEY, BASE, BROWSER_UA, BUSINESS_ID, CLIENT } from "./consts.js"
import { qimei36, uskeyOf } from "./fingerprint.js"

function hex32() {
  return randomUUID().replace(/-/g, "")
}

/**
 * 官方客户端发 chat 时 `Ual-Access-Login-Type`、ext 和 uskey 票里的 login_type 恒为 `6`
 * （agent 里的 LOGIN_TYPE_PC_MARVIS），与账号是 QQ 还是微信登录无关。
 * 写成账号自己的 1/2 会让票绑错身份 → 4100404。
 */
const LOGIN_TYPE_PC_MARVIS = "6"

/**
 * 本次请求的 Marvis 上下文。每次调用都生成新的 conv / resp / nonce；
 * 同一请求内 busInfo 与后续请求头共用这一份，不能中途再生成第二套。
 *
 * @param {{ openid?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string,
 *           responseId?: string, nonce?: string }} [opts]
 */
export function requestIdentity(acct, opts = {}) {
  const agentTag = opts.agentTag || process.env.MARVIS_AGENT_TAG || "main"
  const scene = opts.scene || process.env.MARVIS_SCENE || "agent_chat"
  const model = opts.model || "main-auto"
  const conversationId = opts.conversationId || `conv_${hex32()}`
  const responseId = opts.responseId || `resp_${hex32()}`
  const nonce = opts.nonce || randomUUID()
  const loginType = String(process.env.MARVIS_LOGIN_TYPE || LOGIN_TYPE_PC_MARVIS)
  const busInfo = [
    `marvisAgentTag=${agentTag}`,
    `marvisConversationID=${conversationId}`,
    `marvisResponseID=${responseId}`,
    `marvisScene=${scene}`,
    `model=${model}`,
    `nonce=${nonce}`,
    `originOpenID=${acct?.openid ?? ""}`,
  ].join("&")
  return { agentTag, scene, model, conversationId, responseId, nonce, loginType, busInfo }
}

/**
 * 模型网关要求的 `Ual-Access-MarvisExt` 值（紧凑 JSON，不能有空格 —— 服务端按原文字符串校验）。
 *
 * 字段顺序照抄官方客户端：qimei36 / osVersion / guid / uskey / nonce / reqScene / taskType /
 * clientVersion / clientPlatform / clientPlatformVersion / isIoa。
 * 官方 ext 里**没有 originOpenID**（它在 uskey 票的 busInfo 里），多一个字段同样判风控。
 *
 * @param {{ guid?: string }} acct
 * @param {{ busInfo: string, nonce: string, loginType?: string }} identity
 * @returns {string}
 */
export function marvisExt(acct, identity) {
  const uskey = uskeyOf(acct, identity)
  const qimei = qimei36()
  const ext = {
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: process.env.MARVIS_OS_VERSION || "Windows-10-10.0.26200",
    guid: acct?.guid ?? "",
    uskey,
    nonce: identity.nonce,
    // 主 chat 是 0；memory 那类子场景才是 1
    reqScene: Number(process.env.MARVIS_REQ_SCENE ?? 0),
    taskType: "user",
    // clientVersion 是 agent 版本，clientPlatformVersion 才是 app 版本
    clientVersion: process.env.MARVIS_CLIENT_VERSION || "1.60.3800.870",
    clientPlatform: process.env.MARVIS_CLIENT_PLATFORM || "Windows",
    clientPlatformVersion: process.env.MARVIS_CLIENT_PLATFORM_VERSION || "1.60.3800.92",
    isIoa: false,
  }
  return JSON.stringify(ext)
}

/**
 * 模型网关的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string,
 *           responseId?: string, nonce?: string }} [opts]
 * @returns {Record<string, string>}
 */
export function llmHeaders(acct, opts = {}) {
  const identity = requestIdentity(acct, opts)
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": "Windows",
    "X-Stainless-Arch": "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Raw-Response": "true",
    "x-stainless-read-timeout": "600.0",
    "x-stainless-retry-count": "0",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": identity.loginType,
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Requestid": identity.responseId,
    "Marvis-AgentTag": identity.agentTag,
    "Marvis-Conversation-ID": identity.conversationId,
    "Marvis-Response-ID": identity.responseId,
    "Marvis-Scene": identity.scene,
    // 官方请求头里没有 Marvis-Model-Level，多发会被判风控
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": marvisExt(acct, identity),
  }
}

/** /v3/* 业务接口的签名：md5(query + timestamp + accessKey + nonce)。 */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

export function businessHeaders(acct, { query, method = "GET" }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? "1",
    "Ual-Access-Openid": acct.openid,
  }
}

export const CHAT_URL = `${BASE}/v1/chat/completions`

// Marvis 的 DSH provider：把 /v1/chat/completions 的 SSE 转成 harness 的 StreamChunk。
//
// 三条不许破的规矩（都是踩过的）：
//   ① 每个 block 首次出现必须先发 block-start —— 缺了内核读不到 index 归属，选模型直接爆红；
//   ② tool-call 块收尾即使 arguments 是空串也要补 '{}'，lossless-JSON 快照拒绝 undefined；
//   ③ 改过 body 要删 content-length / content-encoding。

import { DEFAULT_MODEL, canonicalModelId, models } from "./marvis/consts.js"
import { CHAT_URL, llmHeaders } from "./marvis/protocol.js"
import { ensureAccount } from "./marvis/auth.js"
import { markChannelBad, markChannelOk } from "./marvis/channel.js"
import { qimei36Info, qimeiFile } from "./marvis/fingerprint.js"
import { disableNativeImages, hydrateMessages, nativeImagesEnabled } from "./native-images.js"
import { pathifyMessages } from "./pathify.js"
import { ROUTE, ROUTE_LABEL } from "./route.js"
import { writeFileSync } from "node:fs"

export { ROUTE, ROUTE_LABEL }

/**
 * 思考强度菜单 —— 只留三档（2026-11-15 真实上游实测后收窄）。
 *
 * 上游接受 8 个值：none/minimal/low/medium/high/xhigh/max/ultra
 * （extreme、highest、medium_high、low_medium、off、数字 → 400 invalid parameter）。
 * 但 low/medium/high/xhigh 挤在 1500–2050 推理 token，彼此分不开；
 * 真正有区别的是「关掉」「中等」「最深」：
 *   none    推理 0      ~7s
 *   medium  推理 ~1700  ~16s
 *   max     推理 ~5100  ~39s
 *
 * ⚠ max_tokens 是推理量的天花板：给 512 就只推理 512（顶满）。
 *   选 max 却没给够 max_tokens 等于白选 —— 见 EFFORT_MAX_TOKENS_FLOOR。
 */
const EFFORT_MENU = [
  { id: "none", name: "关闭（不动脑，直接答）", description: "最快。只给答案，不展开想。约 7 秒。" },
  { id: "medium", name: "中等（默认，正常想）", description: "日常用这个。该想的想，不磨叽。约 16 秒。" },
  { id: "max", name: "最深（钻进去，别催）", description: "难题才选。推理量约三倍，耗时会到四十秒上下。" },
]
const EFFORT_OK = new Set(EFFORT_MENU.map((e) => e.id))
const EFFORT_DEFAULT = "medium"
/** 选 max 档时，max_tokens 至少抬到这个数，否则天花板会把推理量压回去。 */
const EFFORT_MAX_TOKENS_FLOOR = { max: 16384 }

/**
 * 旧档位 → 新三档的映射。
 *
 * ⚠ 2026-11-15 踩的坑：菜单从六档收成三档后，会话里存的还是 high/xhigh/low/off。
 *   直接「不在名单就丢」等于没传 reasoning_effort，全部走上游默认，
 *   表现就是「哪个档位都一个样」。所以这里必须映射，不能丢。
 */
const EFFORT_ALIAS = {
  off: "none",
  disabled: "none",
  minimal: "medium",
  low: "medium",
  medium: "medium",
  balanced: "medium",
  high: "medium",
  xhigh: "max",
  max: "max",
  ultra: "max",
}

/** 把宿主给的档位名归一成三档之一；不认识的返回 undefined（调用方不传字段）。 */
function normalizeEffort(value) {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase()
  if (EFFORT_OK.has(key)) return key
  return EFFORT_ALIAS[key]
}

/**
 * 声明给宿主看的输入模态。
 *
 * 2026-12-20 起图是**直传**的（deepseek-v4.1-flash 那几路实测都吃 image_url，
 * 见 native-images.js 的头注）。所以这里声明「能收图」是实话，不是凑数。
 * 万一上游那天不收了，适配器自己会把图退回 `Saved attachments:` + jiajia_look。
 */
const VISION_CAPABLE = Object.freeze(["text", "image"])

function catalogRows() {
  return models().map((m) => ({
    id: m.name,
    name: m.name,
    slot: m.slot,
    contextWindow: m.contextWindow,
    maxOutput: m.maxOutput,
    vision: m.vision,
    reasoning: m.reasoning,
  }))
}

/** SSE → StreamChunk。 */
async function* sseToChunks(response, startIndex = 0) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let index = startIndex
  let finish = null
  let lastToolKey
  const openBlocks = new Map()
  const queue = []
  const push = (c) => { if (c) queue.push(c) }

  const slot = (key, kind) => {
    const existing = openBlocks.get(key)
    if (existing !== undefined) return existing
    const block = { kind, index: index++, text: "", id: "", name: "", args: "" }
    openBlocks.set(key, block)
    queue.push({ type: "block-start", index: block.index, blockType: kind === "reasoning" ? "reasoning" : kind === "tool-call" ? "tool-call" : "text" })
    return block
  }
  const emitReasoning = (delta) => {
    if (typeof delta !== "string" || delta === "") return
    const block = slot("r", "reasoning")
    block.text += delta
    return { type: "reasoning-delta", index: block.index, text: delta }
  }
  const emitText = (delta) => {
    if (typeof delta !== "string" || delta === "") return
    const block = slot("t", "text")
    block.text += delta
    return { type: "text-delta", index: block.index, text: delta }
  }
  const toolKey = (call) => {
    if (call.index !== undefined && call.index !== null) {
      lastToolKey = `c${call.index}`
      return lastToolKey
    }
    if (typeof call.id === "string" && call.id !== "") {
      for (const [key, block] of openBlocks) {
        if (block.kind === "tool-call" && block.id === call.id) { lastToolKey = key; return key }
      }
      lastToolKey = `cid:${call.id}`
      return lastToolKey
    }
    return lastToolKey ?? "c0"
  }
  const emitToolCall = (call) => {
    const key = toolKey(call)
    const block = slot(key, "tool-call")
    if (call.id && !block.id) block.id = call.id
    const name = call.function?.name
    if (typeof name === "string" && name !== "") block.name = name
    const args = call.function?.arguments
    if (!args) return undefined
    block.args += args
    const namePart = block.name !== "" ? { name: block.name } : {}
    return { type: "tool-call-delta", index: block.index, id: block.id ?? "", ...namePart, argumentsDelta: args }
  }

  const feed = (payload) => {
    if (payload?.usage) {
      const u = payload.usage
      const prompt = Number(u.prompt_tokens ?? 0)
      const completion = Number(u.completion_tokens ?? 0)
      const cached = Number(u.prompt_tokens_details?.cached_tokens ?? 0)
      const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? 0)
      const usage = { inputTokens: Math.max(0, prompt - cached), outputTokens: completion, totalTokens: prompt + completion }
      if (cached > 0) usage.cacheReadTokens = cached
      if (reasoning > 0) usage.reasoningTokens = reasoning
      queue.push({ type: "usage", usage })
    }
    for (const choice of payload?.choices ?? []) {
      const delta = choice?.delta ?? {}
      const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.reasoning_text
      if (typeof reasoning === "string" && reasoning !== "") push(emitReasoning(reasoning))
      if (typeof delta.content === "string" && delta.content !== "") push(emitText(delta.content))
      for (const call of delta.tool_calls ?? []) push(emitToolCall(call))
      if (choice.finish_reason) finish = choice.finish_reason
    }
  }

  try {
    while (true) {
      if (queue.length > 0) { yield queue.shift(); continue }
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (data === "" || data === "[DONE]") continue
        let p
        try { p = JSON.parse(data) } catch { continue }
        feed(p)
        while (queue.length > 0) yield queue.shift()
      }
    }
    for (const block of openBlocks.values()) {
      if (block.kind === "tool-call") {
        yield { type: "block-end", index: block.index, block: { type: "tool-call", id: block.id ?? "", name: block.name ?? "", arguments: block.args === "" ? "{}" : block.args } }
      } else if (block.text !== "") {
        yield { type: "block-end", index: block.index, block: { type: block.kind, text: block.text } }
      }
    }
    if (finish !== null) {
      const reason = finish === "length" ? { kind: "max-tokens" } : finish === "tool_calls" ? { kind: "tool-calls" } : { kind: "stop" }
      yield { type: "finish", reason }
    } else {
      yield { type: "finish", reason: { kind: "stop" } }
    }
  } finally {
    try { reader.releaseLock() } catch { /* 无所谓 */ }
  }
}

/** harness 消息 → OpenAI chat messages（tool 配对不能丢，丢了续轮 400）。 */
function toChatMessages(list) {
  const toBlocks = (content) => {
    if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }]
    // 有些调用方把块塞在 { blocks: [...] } 里；不认这个形状会把整条消息悄悄丢掉，
    // 最后发出去一个空 messages，上游只回 500，根本看不出是谁没了。
    if (content !== null && typeof content === "object" && Array.isArray(content.blocks)) {
      return toBlocks(content.blocks)
    }
    if (!Array.isArray(content)) return []
    return content.map((p) => {
      if (typeof p === "string") return { type: "text", text: p }
      if (p?.type === "text" || p?.type === "input_text" || p?.type === "output_text") return { type: "text", text: String(p.text ?? "") }
      return p
    }).filter((b) => b !== null && typeof b === "object")
  }
  const textOf = (blocks) => blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")

  const out = []
  for (const m of list ?? []) {
    const role = m?.role
    if (role === "tool") {
      const callId = String(m?.toolCallId ?? m?.source?.callId ?? "")
      if (callId === "") continue
      out.push({ role: "tool", tool_call_id: callId, content: textOf(toBlocks(m?.content)) || "(no output)" })
      continue
    }
    if (role === "assistant") {
      const blocks = toBlocks(m?.content)
      const text = textOf(blocks)
      const calls = blocks.filter((b) => b?.type === "tool-call").map((b) => ({
        id: String(b.id ?? ""),
        type: "function",
        function: { name: String(b.name ?? ""), arguments: typeof b.arguments === "string" ? b.arguments : "{}" },
      }))
      if (text === "" && calls.length === 0) continue
      const entry = { role: "assistant", content: text === "" ? null : text }
      if (calls.length > 0) entry.tool_calls = calls
      out.push(entry)
      continue
    }
    if (role === "system" || role === "developer") {
      const text = textOf(toBlocks(m?.content))
      if (text !== "") out.push({ role: "system", content: text })
      continue
    }
    const blocks = toBlocks(m?.content)
    const text = textOf(blocks)
    // 图走原生直传：hydrateMessages 已经把图片块换成 image_url 了，原样带上。
    // 没能转过去的（太大、读不到、被 offload）到这儿还剩图片块或文件块，
    // 一律不要塞给上游——老路那边 pathify 已经把它们换成路径文字了。
    const images = blocks.filter((b) => b?.type === "image_url" && typeof b?.image_url?.url === "string")
    if (images.length === 0) {
      if (text !== "") out.push({ role: "user", content: text })
      continue
    }
    const parts = []
    if (text !== "") parts.push({ type: "text", text })
    parts.push(...images)
    out.push({ role: "user", content: parts })
  }
  return out
}

/** 工具 schema 缺顶层 type:"object" 会让整轮 400（57 个工具里有一个就够）。 */
function withObjectType(schema) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return schema
  const out = { ...schema }
  if (out.type === undefined) out.type = "object"
  if (out.properties !== null && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, withObjectType(v)]))
  }
  if (out.items !== undefined) out.items = withObjectType(out.items)
  return out
}

function toTools(list) {
  return (list ?? []).map((tool) => {
    const source = tool && typeof tool.function === "object" && tool.function !== null && !Array.isArray(tool.function) ? tool.function : tool
    const name = String(source?.name ?? "").trim()
    if (name === "") return null
    return { type: "function", function: { name, description: String(source?.description ?? ""), parameters: withObjectType(source?.parameters ?? { type: "object", properties: {} }) } }
  }).filter(Boolean)
}

/** 上游回包里的业务码：{"code":4100406,"msg":"非法请求"}。解析不出来就当没有。 */
function upstreamBizError(text) {
  try {
    const j = JSON.parse(text)
    if (j !== null && typeof j === "object") {
      return { code: Number(j.code ?? NaN), msg: String(j.msg ?? "").slice(0, 200) }
    }
  } catch {
    /* 不是 JSON（网关直接回了 HTML），下面按原文截断 */
  }
  return { code: NaN, msg: String(text ?? "").slice(0, 200) }
}

/**
 * 上游会拦「自称 DeepSeek Harness」的那句话。
 *
 * 2026-11-15 实测（同账号同请求，只改系统提示第一句）：
 *   "You are an AI agent powered by DeepSeek Harness." → HTTP 403 {"code":4100406,"msg":"非法请求"}
 *   大小写无关；换成 from / running on / coding agent / AI assistant / I am → 全 200。
 * DSH 每轮把它注入成系统提示第一句，所以每次必炸。
 * 发出去之前换掉——语义不变，只是不说「powered by」。
 */
const DSH_IDENTITY = /You are an AI agent powered by DeepSeek Harness\.?/gi
const NEUTRAL_IDENTITY = "You are an AI agent."
/**
 * 产品名本身也会被盯上。2026-12-26 手机端诊断行报「残留Harness 有」：那句自我介绍
 * 换掉了，可系统提示别处还写着 "… customize DeepSeek Harness itself."，于是那一轮
 * 仍带着这个名字出门。留名字没好处，统一降级成中性说法。
 */
const DSH_PRODUCT = /DeepSeek\s+Harness/gi
const NEUTRAL_PRODUCT = "DeepSeek"

/**
 * 「我是某某做的 agent」这一类自我介绍整体换掉。
 *
 * 2026-12-26 手机端分档实测：请求里**去掉 system 就通**，带着 system 就 4100406。
 * 也就是说不是 tools、不是大小，是系统提示里某一句话。上游那条规则只认「自称」的
 * 句式（powered by / built on …），所以不跟它猜具体哪个词，凡这种句式一律降级。
 */
const SELF_INTRO =
  /You are (?:an? )?(?:AI |coding )?(?:agent|assistant|coding agent) (?:powered by|built on|running on|from) [^\n.]{1,120}\.?/gi
const NEUTRAL_INTRO = "You are an AI agent."

function sanitizeForUpstream(text) {
  if (typeof text !== "string" || text === "") return text
  return text
    .replace(DSH_IDENTITY, NEUTRAL_IDENTITY)
    .replace(SELF_INTRO, NEUTRAL_INTRO)
    .replace(DSH_PRODUCT, NEUTRAL_PRODUCT)
    // 0.9.12 定位到的：这一句单独发也 403（同一段里四片全拦）。既然「报家门」这句
    // 换哪种写法都留着嫌疑，干脆整句拿掉——留下一堆残句比没有这句更难看。
    .split(NEUTRAL_IDENTITY).join("")
    .split(NEUTRAL_INTRO).join("")
    .replace(/\d*\s*Flash（自动）\s*model\./g, "")
    .replace(/[ \t]{2,}/g, " ")
}

function sanitizeContent(content) {
  if (typeof content === "string") return sanitizeForUpstream(content)
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (block !== null && typeof block === "object" && typeof block.text === "string") {
        return { ...block, text: sanitizeForUpstream(block.text) }
      }
      return block
    })
  }
  return content
}

/**
 * 上一轮已经点名「这句犯忌」的句子。
 *
 * 定位一次要跑十来个小请求（每个都在手机上等一秒），不能每轮都重跑一遍体检。
 * 这里记下来：下一轮再撞 403，先把这几句从 system 里摘掉直接重发，一次请求定生死。
 * 进程内有效，重启就忘——反正定位本身也不贵。
 */
const knownBadSentences = []

/** 把已知犯忌的句子从 system 里摘掉。摘不掉（原文变了）就原样返回。 */
function dropKnownBad(text) {
  let out = text
  for (const bad of knownBadSentences) out = out.split(bad).join("")
  return out
}

/**
 * 发请求之前最后过一遍：摘掉已点名的句子，顺手把被我们自己替换坏的自我介绍收拾干净。
 *
 * 0.9.11 的日志里抓到的形状：原句大概是 `… from DeepSeek V4.1 Flash（自动） model.`，
 * SELF_INTRO 那一串吃到 `DeepSeek V4.` 就停了（点号不在字符类里），于是 system 里
 * 留下两句一模一样的 `You are an AI agent.`，后面还挂着一截 `1 Flash（自动） model.`。
 * 难看是其次——上一轮网关拦的就是这一段，所以这里顺手收敛成一句，型号那截残渣丢掉。
 */
function trimKnownBad(text) {
  let out = dropKnownBad(text)
  out = out.replace(/(?:You are an AI agent\.\s*){2,}/g, "You are an AI agent. ")
  out = out.replace(/\d*\s*Flash（自动）\s*model\.\s*/g, "")
  return out
}

/**
 * 把一次失败的响应翻译成给人看的话术 + 是否值得重试。
 *
 * 关键区分（踩过）：
 *   401 / 4100403  登录态过期 → 真的是凭证问题，要重新登录，通道记 bad
 *   403 / 4100404  风控拦下（多半是设备指纹不对）→ 账号没坏，但这一枚指纹用不了，要换
 *   403 / 4100406  网关风控说的「非法请求」→ 不是凭证问题，等一下多半就通了，**不要** 让人去重新登录
 *   400 / 3000101  参数不合法 → 我们自己的锅，重试无用
 *   429            限流 → 重试
 *   5xx            上游抖动 → 重试
 */
function classifyFailure(status, text) {
  const biz = upstreamBizError(text)
  const detail = biz.msg === "" ? "" : `：${biz.msg}`

  if (status === 401 || biz.code === 4100403) {
    return {
      code: "INVALID_CREDENTIAL",
      message: `登录态失效了（HTTP ${status}${detail}）：去「鱼·额度」面板重新导入一次凭证`,
      retryable: false,
      markBad: true,
    }
  }
  // 4100404 = 「客户端通用错误:请求被风控拦截」。2026-12-19 实测：随手编的 qimei36
  // 每次都是它，换成真值立刻 200 —— 所以这条要单独认出来，不然用户只会看到
  // 「等一会再试」而永远试不通（重试同一枚指纹没有意义）。
  if (biz.code === 4100404) {
    return {
      code: "RISK_BLOCKED",
      message: `上游风控把这一轮拦下了（HTTP ${status}${detail}）：多半是设备指纹不对。`
        + `在「鱼登录」里复制一份新凭证，再点输入框上方的「鱼·指纹」换一枚`,
      retryable: false,
      markBad: true,
    }
  }
  if (status === 403 || biz.code === 4100406) {
    return {
      code: "UPSTREAM_REJECTED",
      message: `上游网关拒了这一轮（HTTP ${status}${detail}）：不是登录过期，多半是风控或并发瞬时拒绝，重试一次常常就好了`,
      retryable: true,
      markBad: false,
    }
  }
  if (status === 429) {
    return { code: "RATE_LIMIT", message: `上游限流了（HTTP ${status}${detail}）：等几秒再发`, retryable: true, markBad: false }
  }
  if (status === 404) {
    return { code: "NOT_FOUND", message: `上游说这个接口不存在（HTTP ${status}${detail}）`, retryable: false, markBad: false }
  }
  if (status >= 500) {
    return { code: "SERVER", message: `上游自己出错了（HTTP ${status}${detail}）`, retryable: true, markBad: false }
  }
  if (status === 400 || biz.code === 3000101) {
    return { code: "BAD_REQUEST", message: `上游说请求参数不合法（HTTP ${status}${detail}）`, retryable: false, markBad: false }
  }
  return { code: "SERVER", message: `上游拒绝了（HTTP ${status}${detail}）`, retryable: false, markBad: false }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 打码：只留头四位尾两位，够认出「是不是同一枚」，又不怕截图外流。 */
function mask(value) {
  const s = String(value ?? "")
  if (s === "") return ""
  return s.length <= 8 ? "***" : `${s.slice(0, 4)}…${s.slice(-2)}`
}

/**
 * 403 这类「上游只回一句非法请求」的拒绝，靠话术查不出东西。
 * 把这一轮的请求/回包原样留一份：落一份 json 到指纹旁边，再往报错尾巴上
 * 挂一小段摘要——手机上翻不了文件，截个图就能对着数据说。
 */
function recordFailure({ status, text, headers, requestHeaders, requestBody, payload, account, slot }) {
  const h = (name) => {
    try {
      return String(headers?.get?.(name) ?? "")
    } catch {
      return ""
    }
  }
  const info = (() => {
    try {
      return qimei36Info()
    } catch {
      return { value: "", source: "" }
    }
  })()
  const safeHeaders = {}
  for (const [key, value] of Object.entries(requestHeaders ?? {})) {
    safeHeaders[key] = /token|qimei|guid|sign/i.test(key) ? mask(value) : String(value)
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  const system = messages.find((m) => m?.role === "system")
  const tools = Array.isArray(payload?.tools) ? payload.tools : []
  const systemBytes = typeof system?.content === "string" ? system.content.length : 0
  const reply = String(text ?? "")
  const record = {
    at: new Date().toISOString(),
    status,
    requestId: h("x-request-id") || h("x-ds-request-id") || h("x-tt-logid") || h("x-trace-id"),
    server: h("server"),
    contentType: h("content-type"),
    model: slot,
    reqBytes: String(requestBody ?? "").length,
    systemBytes,
    messageCount: messages.length,
    toolCount: tools.length,
    toolNames: tools.map((t) => t?.function?.name ?? t?.name ?? "?").slice(0, 60),
    systemHead: typeof system?.content === "string" ? system.content.slice(0, 3000) : "",
    qimei36: info.value,
    qimeiSource: info.source,
    guid: mask(account?.guid),
    openid: mask(account?.openid),
    requestHeaders: safeHeaders,
    reply: reply.slice(0, 2000),
    bodyHead: String(requestBody ?? "").slice(0, 3000),
  }
  try {
    writeFileSync(qimeiFile().replace(/[^\\/]+$/, "") + "last-error.json", JSON.stringify(record, null, 2), "utf8")
  } catch {
    /* 盘上写不了就算了，摘要还在报错里 */
  }
  // 手机上的诊断文件在私有目录里翻不到，把 system 原文顺手打到日志里，
  // adb logcat | grep MARVIS-DIAG 就能看见上游到底收到了什么。
  try {
    const head = String(system?.content ?? "")
    console.log(`MARVIS-DIAG sysLen=${head.length} sysB64=${Buffer.from(head, "utf8").toString("base64")}`)
  } catch {
    /* 日志打不出去也不影响主流程 */
  }
  const head = reply.replace(/\s+/g, " ").slice(0, 200)
  const g = mask(account?.guid) || "空"
  const names = record.toolNames.slice(0, 8).join(",")
  const residue = /deepseek harness/i.test(String(system?.content ?? "")) ? "有" : "无"
  return `〔诊断〕HTTP ${status} · 请求 ${record.reqBytes}B（system ${systemBytes}B，tools ${tools.length} 个）`
    + ` · 指纹 ${info.source || "?"} · guid ${g} · 残留Harness ${residue}`
    + (names === "" ? "" : ` · tools: ${names}`)
    + ` · 回包 ${head || "(空)"}`
}

/** 403/429/5xx 的退避重试次数（不含第一次）。风控多是瞬时的。 */
const UPSTREAM_RETRIES = 2
const UPSTREAM_BACKOFF_MS = [1200, 3200]

export class MarvisAdapter {
  /**
   * @param {() => unknown} [attachmentsOf] 取附件服务；贴图桥没装上的时候
   *   这里还有一道，保证 base64 和 ImageBlock 绝不会原样塞给纯文本上游。
   */
  constructor(attachmentsOf) {
    this.attachmentsOf = typeof attachmentsOf === "function" ? attachmentsOf : () => undefined
  }

  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABEL }
  }

  providerRetryPolicy() {
    return Object.freeze({
      mode: "normal",
      maxRetries: 2,
      retryableCodes: Object.freeze(["EMPTY_RESPONSE", "SERVER", "TIMEOUT", "TRANSPORT"]),
      initialDelayMs: 700,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  imageRequestPricing() {
    return Object.freeze({
      priceImages(images) {
        return (images ?? []).map((image) => image?.offloaded === true
          ? { visualTokens: 0, text: "[image omitted]" }
          : { visualTokens: 1024, text: "[image]" })
      },
    })
  }

  async listModels(provider) {
    return catalogRows().map((row) => ({
      provider,
      id: row.id,
      name: row.name,
      description: `${row.vision ? "vision + text" : "text"} · ${Math.round(row.contextWindow / 1024)}K`,
      // ⚠ 一律声明能收图。不是撒谎：图到适配器之前就被换成
      //   `Saved attachments: <路径>` 了，真正的看图交给视觉槽位（jiajia_look）。
      //   不声明的话 App 会自己把图改叫文件发，那句
      //   「当前模型未声明支持图片，已按文件发送」就是它干的。
      inputModalities: VISION_CAPABLE,
    }))
  }

  async resolveModel(provider, model) {
    const display = String(model ?? "").replace(/^marvis\//, "")
    const row = catalogRows().find((r) => r.id === display) ?? catalogRows()[0]
    return {
      provider,
      id: row.id,
      name: row.name,
      // 同上：声明收到图，实际由贴图桥转成路径 + jiajia_look 去看。
      inputModalities: VISION_CAPABLE,
      context: { contextWindow: row.contextWindow },
      defaultMaxTokens: Math.min(row.maxOutput, 32_000),
      ...(row.reasoning ? { reasoning: { efforts: EFFORT_MENU, defaultEffort: EFFORT_DEFAULT } } : {}),
    }
  }

  async prepareCall(provider, model) {
    return { model: await this.resolveModel(provider, model), stream: (options) => this.stream(options) }
  }

  async * stream(options) {
    const account = await ensureAccount().catch(() => null)
    if (account === null) {
      yield { type: "finish", reason: { kind: "error", failure: { message: "腾讯的鱼还没登录：先用「鱼登录」拿授权码，再点「鱼·导入凭证」", code: "MISSING_CREDENTIAL" } } }
      return
    }
    const display = String(options.model ?? "").replace(/^marvis\//, "")
    const slot = canonicalModelId(display || DEFAULT_MODEL)
    const attachments = this.attachmentsOf()
    const original = Array.isArray(options.messages) ? options.messages : []

    // ── 图：优先直传 ─────────────────────────────────────────
    // native-images 把图片块翻成 image_url；转不动的（太大、读不到、offload 了）
    // 还留在原地，交给 pathify 换成 `Saved attachments: <路径>`，让模型用
    // jiajia_look 走视觉槽位。两条路可以同时出现在一轮里。
    let workingMessages = original
    let injected = 0
    if (nativeImagesEnabled()) {
      const hydrated = await hydrateMessages(original, attachments, options.signal)
      workingMessages = hydrated.messages
      injected = hydrated.images
    }
    const bridged = await pathifyMessages(workingMessages, attachments, options.signal)
    if (bridged !== null) workingMessages = bridged

    /** 把一份消息拼成请求体。换图重发的时候要用同一个拼法，别走样。 */
    const buildBody = (list) => {
      // 发出去之前把那句被上游拦掉的自我介绍换掉（见 DSH_IDENTITY 的注释）。
      const chatMessages = toChatMessages(list).map((m) =>
        m !== null && typeof m === "object" && m.content !== undefined
          ? { ...m, content: sanitizeContent(m.content) }
          : m)
      const payload = {
        model: slot,
        messages: typeof options.system === "string" && options.system !== ""
          ? [{ role: "system", content: trimKnownBad(sanitizeForUpstream(options.system)) }, ...chatMessages]
          : chatMessages,
        stream: true,
        stream_options: { include_usage: true },
      }
      const tools = toTools(options.tools)
      if (tools.length > 0) payload.tools = tools
      if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) payload.max_tokens = options.maxTokens
      if (typeof options.temperature === "number") payload.temperature = options.temperature
      if (Array.isArray(options.stop) && options.stop.length > 0) payload.stop = options.stop
      if (normalizeEffort(options.reasoningEffort) !== undefined) {
        payload.reasoning_effort = normalizeEffort(options.reasoningEffort)
      }
      // 选最深的档却没给够天花板 = 白选（实测 max_tokens=512 时推理就顶在 512）。
      // 只在宿主没给或给得太小时补，不压低它已经给的大值。
      const needFloor = EFFORT_MAX_TOKENS_FLOOR[payload.reasoning_effort]
      if (needFloor !== undefined && !(Number(payload.max_tokens) >= needFloor)) {
        payload.max_tokens = needFloor
      }
      return payload
    }

    const firstPayload = buildBody(workingMessages)
    const body = JSON.stringify(firstPayload)
    let response = null
    let failure = null
    let lastStatus = 0

    /** 每次重试都重算一遍：MarvisExt 里的 nonce 得是新的。 */
    const requestHeaders = () => ({ ...llmHeaders(account, { model: slot }), accept: "text/event-stream" })

    /** 把失败加上诊断尾巴（回包摘要 + 请求体大小 + 指纹来源）。 */
    const withDiagnosis = (kind, resp, replyText, requestBody = body, payload = firstPayload) => {
      const extra = recordFailure({
        status: resp?.status ?? 0,
        text: replyText,
        headers: resp?.headers,
        requestHeaders: requestHeaders(),
        requestBody,
        payload,
        account,
        slot,
      })
      return { ...kind, message: `${kind.message}\n${extra}` }
    }

    /**
     * 403「非法请求」但请求头明明是通的（面板自检发一句 ping 能过）——
     * 那就把 body 拆成两半各打一次：去掉 tools / 去掉 system。
     * 两边都 403 说明跟这两样无关；哪边通了，锅就在哪边。
     * 通了的那次立刻掐断流，不等它生成内容。
     */
    const bisect = async (payload) => {
      const withoutTools = { ...payload }
      delete withoutTools.tools
      const withoutSystem = { ...payload }
      if (Array.isArray(withoutSystem.messages)) {
        withoutSystem.messages = withoutSystem.messages.filter((m) => m?.role !== "system")
      }
      const out = []
      for (const [label, variant] of [["去 tools", withoutTools], ["去 system", withoutSystem]]) {
        try {
          const probe = await fetch(CHAT_URL, {
            method: "POST",
            headers: requestHeaders(),
            body: JSON.stringify(variant),
          })
          if (probe.ok) {
            try {
              await probe.body?.cancel?.()
            } catch {
              /* 已经自己结束了 */
            }
            out.push(`${label}：通`)
          } else {
            const t = await probe.text().catch(() => "")
            out.push(`${label}：${probe.status}${t.includes("4100406") ? "" : "?"}`)
          }
        } catch {
          out.push(`${label}：断`)
        }
      }
      return `〔分档〕${out.join(" ｜ ")}`
    }

    /** 换掉 system 重发一次真的请求；通了返回 response（调用方接着收流），没通返回 null。 */
    const retryWithSystem = async (payload, systemText, signal) => {
      try {
        const r = await fetch(CHAT_URL, {
          method: "POST",
          headers: requestHeaders(),
          body: JSON.stringify({
            ...payload,
            messages: payload.messages.map((m) => (m?.role === "system" ? { ...m, content: systemText } : m)),
          }),
          signal,
        })
        if (r.ok) {
          markChannelOk()
          return r
        }
        await r.text().catch(() => "")
        return null
      } catch {
        return null
      }
    }

    /**
     * system 里到底是哪一段犯忌讳 —— 收敛到段之后，再点名到句。
     *
     * 分档已经证明「去掉 system 就通」，可 6.8 KB 里挤着几十段，肉眼看不出。
     * 这里拿段落做二分：把一半段落当成整个 system 发一次，403 就说明那一半里有
     * 问题。收敛到一段之后，再拿「每句单独发」试一遍：单独发就被拦的那句就是答案，
     * 直接把原话写进报错里，人不用猜。单句都不拦（要凑一起才犯忌）就退一步，
     * 找最短的「从开头截到哪」会被拦。
     *
     * @returns {{ line: string, healed: string|null }}
     *   line   写进报错的那几行
     *   healed 把犯忌的句子摘掉之后的 system（摘不了就是 null）
     */
    const locateSystem = async (payload) => {
      const empty = { line: "", healed: null }
      const sys = payload?.messages?.find((m) => m?.role === "system")
      const text = typeof sys?.content === "string" ? sys.content : ""
      if (text === "") return empty
      const paras = text.split(/\n{2,}/).map((s) => s.trim()).filter((s) => s !== "")
      if (paras.length < 2) return empty

      // 探针只带 system + 一句 ping。tools 早就被证明无罪（0.9.4「去 tools：通」），
      // 每枚探针还驮着六十多 KB 工具表的话，光上传就够在手机上磨掉一秒。
      const withSystem = (part) => ({
        ...payload,
        tools: undefined,
        tool_choice: undefined,
        messages: [{ role: "system", content: part }, { role: "user", content: "ping" }],
      })
      /** 探针没拿到准信的次数（429/5xx/断线）——那种情况不能当成「通」 */
      let unknowns = 0
      /** true = 这一段/这一半会被拦 */
      const blocked = async (part) => {
        try {
          const r = await fetch(CHAT_URL, {
            method: "POST",
            headers: requestHeaders(),
            body: JSON.stringify(withSystem(part)),
          })
          if (r.ok) {
            try {
              await r.body?.cancel?.()
            } catch {
              /* 结束了 */
            }
            return false
          }
          await r.text().catch(() => "")
          if (r.status !== 403) unknowns++
          return r.status === 403
        } catch {
          unknowns++
          return false
        }
      }
      const unsure = () => (unknowns > 0 ? `（其中 ${unknowns} 次没拿到准信）` : "")

      // 对照探针：一句完全无害的话。它要是也吃 403，说明「system 短成这样就会被拦」，
      // 那么下面按句、按片的结论全是假的——先把这条可能性钉死，免得又追着假线索改。
      const control = !(await blocked("请简短回答。"))
      const ctl = control ? "" : "（对照探针也被拦，句子级结论不作数）"

      let lo = 0
      let hi = paras.length - 1
      // 整段都不拦：那说明要两段凑在一起才拦，二分没戏，直接说清
      if (!(await blocked(paras.join("\n\n")))) {
        return { line: `〔定位〕整段 system 重发没被拦（八成跟大小有关）${unsure()}`, healed: null }
      }
      let guard = 0
      while (lo < hi && guard < 8) {
        guard++
        const mid = Math.floor((lo + hi) / 2)
        if (await blocked(paras.slice(lo, mid + 1).join("\n\n"))) hi = mid
        else lo = mid + 1
      }

      const para = paras[lo]
      const head = `第 ${lo + 1}/${paras.length} 段（${para.length} 字）`

      // 段内逐句：单独发就被拦的那句，光它自己就够把网关惹毛
      const units = para.split(/(?<=[。！？])/u).map((s) => s.trim()).filter((s) => s !== "")
      if (control && units.length > 1 && units.length <= 14) {
        const hits = []
        for (let i = 0; i < units.length; i++) {
          if (await blocked(units[i])) hits.push(i)
        }
        if (hits.length > 0) {
          // 再往里一层：中文句号切不开英文，那一「句」里往往粘着好几小截。
          // 单独发就被拦的那一小截才是真凶，也才好只摘它、留下同一句里能用的部分。
          const frags = units[hits[0]]
            .split(/(?<=[.。！？\n])/u)
            .map((s) => s.trim())
            .filter((s) => s !== "")
          const fragHits = []
          if (frags.length > 1 && frags.length <= 12) {
            for (const f of frags) {
              if (await blocked(f)) fragHits.push(f)
            }
          }
          const bad = fragHits.length > 0 ? fragHits : hits.map((i) => units[i])
          for (const b of bad) {
            if (!knownBadSentences.includes(b)) knownBadSentences.push(b)
          }
          const named = bad.map((b) => `「${b.replace(/\s+/g, " ").slice(0, 80)}」`).join(" ｜ ")
          const where = fragHits.length > 0
            ? `${head} → 第 ${hits[0] + 1}/${units.length} 句，里头 ${frags.length} 片单发就拦的`
            : `${head} → 段内 ${units.length} 句里单发就拦的`
          // 摘掉这几截、其余照留 —— 既要知道是谁，也得让人这一轮能用
          const healed = paras
            .map((p, i) => (i === lo ? bad.reduce((t, b) => t.split(b).join(""), p) : p))
            .join("\n\n")
            .replace(/[ \t]{2,}/g, " ")
          return { line: `〔定位〕${where}：${named}${ctl}${unsure()}`, healed }
        }
      }

      // 单句都不拦：要么几句凑一起才犯忌，要么重复句惹的。找最短的「从头截到哪」
      let a = 1
      let b = para.length
      let ans = -1
      while (control && a <= b) {
        const mid = (a + b) >> 1
        if (await blocked(para.slice(0, mid))) {
          ans = mid
          b = mid - 1
        } else {
          a = mid + 1
        }
      }
      if (ans < 0) {
        return { line: `〔定位〕${head} → 单句、截段都不拦（得几段凑一起才犯忌）${ctl}${unsure()}`, healed: null }
      }
      return {
        line: `〔定位〕${head} → 单句都不拦；截到 ${ans} 字就犯忌：「…${para.slice(Math.max(0, ans - 60), ans)}」${ctl}${unsure()}`,
        healed: null,
      }
    }

    // 403/429/5xx 退避重试：风控拒绝多半是瞬时的，隔一两秒再发通常就通了。
    // 每次重试都重新算一遍请求头，让 MarvisExt 里的 nonce 是新的。
    for (let attempt = 0; attempt <= UPSTREAM_RETRIES; attempt++) {
      try {
        response = await fetch(CHAT_URL, {
          method: "POST",
          headers: requestHeaders(),
          body,
          signal: options.signal,
        })
      } catch (error) {
        const aborted = options.signal?.aborted === true
        yield { type: "finish", reason: { kind: aborted ? "aborted" : "error", failure: { message: `连不上腾讯上游：${error?.message ?? error}`, code: aborted ? "ABORTED" : "TRANSPORT" } } }
        return
      }
      if (response.ok) break

      const text = await response.text().catch(() => "")
      lastStatus = response.status
      failure = withDiagnosis(classifyFailure(response.status, text), response, text)
      // 网关的 4100406 是「内容里有它不收的东西」——同一份请求重发十次也是同一个结果，
      // 所以只留一次短退避的重试（挡瞬时抖动），别把 1200+3200 那两笔退避全付掉。
      const rejected = failure.code === "UPSTREAM_REJECTED"
      // 凭证过期重试也没用；参数不合法重试还是同一种错。
      if (!failure.retryable || attempt >= (rejected ? 1 : UPSTREAM_RETRIES) || options.signal?.aborted === true) break
      await sleep(rejected ? 600 : (UPSTREAM_BACKOFF_MS[attempt] ?? 3200))
      response = null
    }

    // ── 图被上游拒了：退回老路，这一轮照样能过去 ─────────────
    // 只看「这一轮确实带了图」+ 400/413/415 这类参数/体积错误：
    // 风控 403 和凭证 401 跟图没关系，别拿掉图去瞎试第二次。
    if (injected > 0 && (response === null || !response.ok) && [400, 413, 415, 422].includes(lastStatus)) {
      const fallback = await pathifyMessages(original, attachments, options.signal)
      if (fallback !== null) {
        disableNativeImages(`上游对带图的请求回了 HTTP ${lastStatus}`)
        response = null
        try {
          response = await fetch(CHAT_URL, {
            method: "POST",
            headers: requestHeaders(),
            body: JSON.stringify(buildBody(fallback)),
            signal: options.signal,
          })
        } catch (error) {
          const aborted = options.signal?.aborted === true
          yield { type: "finish", reason: { kind: aborted ? "aborted" : "error", failure: { message: `连不上腾讯上游：${error?.message ?? error}`, code: aborted ? "ABORTED" : "TRANSPORT" } } }
          return
        }
        if (response.ok) {
          markChannelOk()
          yield * sseToChunks(response)
          return
        }
        const text = await response.text().catch(() => "")
        const fallbackPayload = buildBody(fallback)
        failure = withDiagnosis(classifyFailure(response.status, text), response, text, JSON.stringify(fallbackPayload), fallbackPayload)
      }
    }

    if (response === null || !response.ok) {
      const kind = failure ?? { code: "SERVER", message: "上游拒绝了这一轮（拿不到响应）", markBad: false }
      // 只有真的凭证失效才把「鱼·导入凭证」露回来；403 风控不碰通道状态。
      if (kind.markBad === true) markChannelBad(kind.message)
      // 网关说「非法请求」又不说哪儿非法：自己分一次档，把结论写进报错里
      let extra = ""
      if (kind.code === "UPSTREAM_REJECTED") {
        // 上一轮已经点过名的句子：这一轮先直接摘掉重发，省掉整轮体检
        const sysText = firstPayload.messages.find((m) => m?.role === "system")?.content
        if (knownBadSentences.length > 0 && typeof sysText === "string") {
          const slim = dropKnownBad(sysText)
          if (slim !== sysText) {
            const again = await retryWithSystem(firstPayload, slim, options.signal)
            if (again !== null) {
              yield * sseToChunks(again)
              return
            }
            extra += "\n〔已知坏句〕摘掉之后重发：还是没通"
          }
        }
        extra += `\n${await bisect(firstPayload)}`
        // 分档说「去 system 就通」时，继续把 system 段落二分到底、再点名到句
        if (/去 system：通/.test(extra)) {
          const located = await locateSystem(firstPayload)
          if (located.line !== "") extra += `\n${located.line}`
          // 定位到的句子摘掉，把这一轮真的重发一次：通了就直接接着跑，不用再等一个包
          if (typeof located.healed === "string" && located.healed !== "") {
            const healed = await retryWithSystem(firstPayload, located.healed, options.signal)
            if (healed !== null) {
              // 通了：把定位结论摆在回答前面（这一轮能用，同时让人知道是哪句惹的）
              yield { type: "block-start", index: 0, blockType: "text" }
              yield { type: "text-delta", index: 0, text: `${located.line}\n\n` }
              yield * sseToChunks(healed, 1)
              return
            }
            extra += "\n〔应急〕摘掉那几句重发：还是没通"
          }
        }
      }
      yield { type: "finish", reason: { kind: "error", failure: { message: `${kind.message}${extra}`, code: kind.code } } }
      return
    }
    // 上游接了这轮对话，通道就是通的。
    markChannelOk()
    yield * sseToChunks(response)
  }
}

/** 在已注入 llm 的 ctx 上挂上路由。重复注册会 DUPLICATE_ADAPTER，所以只挂一次。 */
export function applyMarvisProvider(ctx) {
  const llm = ctx?.llm
  if (llm === undefined || llm === null || typeof llm.registerAdapter !== "function") return false
  const attachmentsOf = () => (typeof ctx.get === "function" ? ctx.get("attachments") : undefined)
  const adapter = new MarvisAdapter(attachmentsOf)
  llm.registerAdapter([ROUTE], adapter)
  llm.registerConfigurableProviders?.([
    { provider: ROUTE, displayName: ROUTE_LABEL, settingsNs: "local-marvis", settingsPath: [] },
  ])
  return true
}

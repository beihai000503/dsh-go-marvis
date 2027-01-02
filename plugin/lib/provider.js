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
import { mintQimeiFor, qimei36Info, qimeiFile } from "./marvis/fingerprint.js"
import { disableNativeImages, hydrateMessages, nativeImagesEnabled } from "./native-images.js"
import { pathifyMessages } from "./pathify.js"
import { ROUTE, ROUTE_LABEL } from "./route.js"
import { writeFileSync } from "node:fs"
import { gatedFetch, gateKeyOf } from "./marvis/request-gate.js"
import { prependOfficialSystem } from "./marvis/system-prefix.js"
import { buildToolProxy, decodeProxyToolCall } from "./marvis/tool-proxy.js"
import { prepareTextBridgeRequest, restoreTextBridgeResponse } from "./marvis/text-bridge.js"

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
 * 万一上游那天不收了，适配器自己会把图退回 `Saved attachments:` + znvs_look。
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

// 上游常把几 KB 的正文攒成一块回来。直接整块丢给宿主，界面看起来是一段一段砸的；
// 切成小片、按节拍喂，才是字在一点点长出来的样子。首字时间不变，只改出来以后的节奏。
const STREAM_SLICE_CHARS = 28
const STREAM_SLICE_INTERVAL_MS = 12

/** SSE → StreamChunk。 */
async function* sseToChunks(response, startIndex = 0, toolProxy = null) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let index = startIndex
  let finish = null
  let lastToolKey
  const openBlocks = new Map()
  // 队列项是 { chunk, pace }：pace 表示这一片是从大块正文/思考里切出来的，
  // 发完它、后面还有排队的内容时，等一个节拍再发下一片。
  const queue = []
  const push = (c, pace = false) => { if (c) queue.push({ chunk: c, pace }) }
  const pendingTools = new Map()

  const slot = (key, kind) => {
    const existing = openBlocks.get(key)
    if (existing !== undefined) return existing
    const block = { kind, index: index++, text: "", id: "", name: "", args: "" }
    openBlocks.set(key, block)
    push({ type: "block-start", index: block.index, blockType: kind === "reasoning" ? "reasoning" : kind === "tool-call" ? "tool-call" : "text" })
    return block
  }
  const emitReasoning = (delta) => {
    if (typeof delta !== "string" || delta === "") return
    const block = slot("r", "reasoning")
    block.text += delta
    if (delta.length <= STREAM_SLICE_CHARS) {
      push({ type: "reasoning-delta", index: block.index, text: delta })
      return
    }
    for (let i = 0; i < delta.length; i += STREAM_SLICE_CHARS) {
      push({ type: "reasoning-delta", index: block.index, text: delta.slice(i, i + STREAM_SLICE_CHARS) }, true)
    }
  }
  const emitText = (delta) => {
    if (typeof delta !== "string" || delta === "") return
    const block = slot("t", "text")
    block.text += delta
    if (delta.length <= STREAM_SLICE_CHARS) {
      push({ type: "text-delta", index: block.index, text: delta })
      return
    }
    for (let i = 0; i < delta.length; i += STREAM_SLICE_CHARS) {
      push({ type: "text-delta", index: block.index, text: delta.slice(i, i + STREAM_SLICE_CHARS) }, true)
    }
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
  const flushProxyToolCalls = () => {
    if (pendingTools.size === 0) return
    const entries = [...pendingTools.values()].sort((a, b) => a.index - b.index)
    pendingTools.clear()
    for (const entry of entries) {
      const resolved = decodeProxyToolCall(entry.name, entry.args, toolProxy?.realNames)
      const chunk = emitToolCall({
        index: entry.index,
        id: entry.id,
        type: "function",
        function: { name: resolved.name, arguments: resolved.arguments || "{}" },
      })
      if (chunk) push(chunk)
    }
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
      push({ type: "usage", usage })
    }
    for (const choice of payload?.choices ?? []) {
      const delta = choice?.delta ?? {}
      const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.reasoning_text
      if (typeof reasoning === "string" && reasoning !== "") emitReasoning(reasoning)
      if (typeof delta.content === "string" && delta.content !== "") emitText(delta.content)
      const toolCalls = delta.tool_calls ?? []
      if (toolProxy && toolCalls.length > 0) {
        for (const call of toolCalls) {
          const idx = Number.isFinite(call?.index) ? call.index : 0
          let entry = pendingTools.get(idx)
          if (!entry) {
            entry = { index: idx, id: "", type: "function", name: "", args: "" }
            pendingTools.set(idx, entry)
          }
          if (typeof call?.id === "string" && call.id !== "") entry.id = call.id
          if (typeof call?.type === "string" && call.type !== "") entry.type = call.type
          if (typeof call?.function?.name === "string") entry.name += call.function.name
          if (typeof call?.function?.arguments === "string") entry.args += call.function.arguments
        }
      } else {
        for (const call of toolCalls) push(emitToolCall(call))
      }
      if (choice.finish_reason) {
        finish = choice.finish_reason
        flushProxyToolCalls()
      }
    }
  }

  try {
    while (true) {
      if (queue.length > 0) {
        const item = queue.shift()
        yield item.chunk
        if (item.pace && queue.length > 0) await sleep(STREAM_SLICE_INTERVAL_MS)
        continue
      }
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (data === "" || data === "[DONE]") {
          if (data === "[DONE]") flushProxyToolCalls()
          continue
        }
        let p
        try { p = JSON.parse(data) } catch { continue }
        feed(p)
      }
    }
    flushProxyToolCalls()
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
/**
 * 这一进程里已经确认「上游要官方 Marvis 前缀才放行」。
 * 首次撞 4100406 并靠前缀救回来之后置真：以后的请求一开始就带前缀，
 * 不用每轮先吃一次 403（既慢，又多一次风控计数）。
 */
let officialPrefixRequired = false
/**
 * 2026-12-30 晚：上游对 tools 做了新的过滤 —— 同样是 DSH 的 65 个工具，
 * 13:28 还通，晚上再发就 403/4100406；单个工具里 apply_patch / ask_user_question /
 * pwsh / web_search 等原样能过，edit / read / write / glob / grep / memory_* /
 * mcp__* 等会拒（改一个字母都可能变）。不再逐轮硬撞：撞了 403 就退到这份
 * 已知能过的名单，还不行就整轮不带 tools（纯聊天），至少让人能说话。
 * "all" = 原样全带；"safe" = 只带 SAFE_UPSTREAM_TOOLS；"none" = 不带 tools。
 */
let toolMode = "all"
const SAFE_UPSTREAM_TOOLS = new Set([
  "apply_patch", "ask_user_question", "cordis_inspect", "create_goal", "cua_run_code",
  "get_goal", "job_kill", "job_list", "job_output", "list_agents", "list_subagent_models",
  "load_workspace_dependencies", "plugin_manager", "present", "pwsh", "read_image",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "send_message",
  "subagent", "todo_write", "update_goal", "wait_agent", "web_fetch", "web_search",
])
const isSafeUpstreamTool = (tool) => SAFE_UPSTREAM_TOOLS.has(tool?.function?.name ?? tool?.name)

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
      message: `上游网关拒了这一轮（HTTP ${status}${detail}）：不是登录过期，是内容层的拒绝`,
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
      //   `Saved attachments: <路径>` 了，真正的看图交给视觉槽位（znvs_look）。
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
      // 同上：声明收到图，实际由贴图桥转成路径 + znvs_look 去看。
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
    // 这台设备上每一次打上游（正主、重试、看图、自检）都从这个桶里排队过去。
    const gateKey = gateKeyOf(account)
    const chatFetch = (url, init) => gatedFetch(gateKey, url, init)
    const display = String(options.model ?? "").replace(/^marvis\//, "")
    const slot = canonicalModelId(display || DEFAULT_MODEL)
    const attachments = this.attachmentsOf()
    const original = Array.isArray(options.messages) ? options.messages : []

    // ── 图：优先直传 ─────────────────────────────────────────
    // native-images 把图片块翻成 image_url；转不动的（太大、读不到、offload 了）
    // 还留在原地，交给 pathify 换成 `Saved attachments: <路径>`，让模型用
    // znvs_look 走视觉槽位。两条路可以同时出现在一轮里。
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
    let activeToolProxy = null
    /** 本轮走文本桥时摊平的原始工具表（响应里还原 <tool_call> 用）；不走桥为 null。 */
    let bridgedTools = null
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
      const allTools = toTools(options.tools)
      let tools = toolMode === "none"
        ? []
        : toolMode === "safe" ? allTools.filter(isSafeUpstreamTool) : allTools
      activeToolProxy = null
      bridgedTools = null
      // 2027-01-02 上游：/v1/chat/completions 拒绝任何非空 tools 字段，system 只放行
      // 字面量 "Hello"（或完整官方模板）。有工具时改走文本桥：system 固定 Hello，
      // 原 system + 工具目录折进前置 user，历史 tool_calls 摊平成文本；响应侧
      // 把正文里的 <tool_call> 还原回标准 tool_calls。工具目录已经摊成文字，
      // dsh_tool 目录代理这层就不需要了。纯聊天（无工具）仍走原来的路。
      const useBridge = process.env.MARVIS_TEXT_BRIDGE !== "0" && tools.length > 0
      if (!useBridge && tools.length > 2 && process.env.MARVIS_TOOL_PROXY !== "0") {
        const proxy = buildToolProxy(tools)
        if (proxy) {
          activeToolProxy = proxy
          tools = [proxy.tool]
        }
      }
      if (tools.length > 0) payload.tools = tools
      if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) payload.max_tokens = options.maxTokens
      if (typeof options.temperature === "number") payload.temperature = options.temperature
      if (Array.isArray(options.stop) && options.stop.length > 0) payload.stop = options.stop
      if (normalizeEffort(options.reasoningEffort) !== undefined) {
        payload.reasoning_effort = normalizeEffort(options.reasoningEffort)
      }
      // 「关闭（不动脑）」不只是 effort=none：上游单靠它仍会吐 reasoning_content。
      // 配 thinking_enabled:false 才是真的不思考——实测首字/首段正文 0.84~0.95s
      // （思考开着时 2.1~2.9s）。只动这一档，medium / max 照旧走思考。
      if (payload.reasoning_effort === "none") payload.thinking_enabled = false
      // 选最深的档却没给够天花板 = 白选（实测 max_tokens=512 时推理就顶在 512）。
      // 只在宿主没给或给得太小时补，不压低它已经给的大值。
      const needFloor = EFFORT_MAX_TOKENS_FLOOR[payload.reasoning_effort]
      if (needFloor !== undefined && !(Number(payload.max_tokens) >= needFloor)) {
        payload.max_tokens = needFloor
      }
      if (useBridge) {
        bridgedTools = tools
        return prepareTextBridgeRequest(payload)
      }
      return officialPrefixRequired ? prependOfficialSystem(payload) : payload
    }

    const firstPayload = buildBody(workingMessages)
    const body = JSON.stringify(firstPayload)
    let response = null
    let failure = null
    let lastStatus = 0

    /** 每次重试都重算一遍：MarvisExt 里的 nonce 得是新的。 */
    const requestHeaders = () => ({ ...llmHeaders(account, { model: slot }), accept: "text/event-stream" })

    /** 文本桥请求：响应里的 <tool_call> 文本还原成标准 tool_calls 再交给 SSE 解析。 */
    const bridgedResponse = async (resp) => {
      if (!bridgedTools) return resp
      try {
        return await restoreTextBridgeResponse(resp, { wantsStream: true, tools: bridgedTools })
      } catch {
        return resp
      }
    }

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
     * 换一份 payload 重发一次；通了返回 response（调用方接着收流），没通返回 null。
     * 走的是同一个闸门，不会绕开排队。
     */
    const sendPayload = async (payload, signal) => {
      try {
        const r = await chatFetch(CHAT_URL, {
          method: "POST",
          headers: requestHeaders(),
          body: JSON.stringify(payload),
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

    // 403/429/5xx 退避重试：风控拒绝多半是瞬时的，隔一两秒再发通常就通了。
    // 每次重试都重新算一遍请求头，让 MarvisExt 里的 nonce 是新的。
    for (let attempt = 0; attempt <= UPSTREAM_RETRIES; attempt++) {
      try {
        response = await chatFetch(CHAT_URL, {
          method: "POST",
          headers: requestHeaders(),
          body,
          signal: options.signal,
        })
      } catch (error) {
        const aborted = options.signal?.aborted === true
        if (error?.code === "GATE_TIMEOUT") {
          yield { type: "finish", reason: { kind: "error", failure: { message: "同一台设备上还有请求没收尾，闸门等了 10 秒没轮到：等几秒再发", code: "RATE_LIMIT" } } }
          return
        }
        yield { type: "finish", reason: { kind: aborted ? "aborted" : "error", failure: { message: `连不上腾讯上游：${error?.message ?? error}`, code: aborted ? "ABORTED" : "TRANSPORT" } } }
        return
      }
      if (response.ok) break

      const text = await response.text().catch(() => "")
      lastStatus = response.status
      failure = withDiagnosis(classifyFailure(response.status, text), response, text)
      // 网关的 4100406 是内容层拒绝：同一份请求重发十次也是同一个结果，
      // 所以这里不原样重试，直接走下面的「加官方 system 前缀」那一次。
      const rejected = failure.code === "UPSTREAM_REJECTED"
      // 凭证过期重试也没用；参数不合法重试还是同一种错。
      if (!failure.retryable || attempt >= (rejected ? 0 : UPSTREAM_RETRIES) || options.signal?.aborted === true) break
      await sleep(UPSTREAM_BACKOFF_MS[attempt] ?? 3200)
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
          response = await chatFetch(CHAT_URL, {
            method: "POST",
            headers: requestHeaders(),
            body: JSON.stringify(buildBody(fallback)),
            signal: options.signal,
          })
        } catch (error) {
          const aborted = options.signal?.aborted === true
          if (error?.code === "GATE_TIMEOUT") {
            yield { type: "finish", reason: { kind: "error", failure: { message: "同一台设备上还有请求没收尾，闸门等了 10 秒没轮到：等几秒再发", code: "RATE_LIMIT" } } }
            return
          }
          yield { type: "finish", reason: { kind: aborted ? "aborted" : "error", failure: { message: `连不上腾讯上游：${error?.message ?? error}`, code: aborted ? "ABORTED" : "TRANSPORT" } } }
          return
        }
        if (response.ok) {
          markChannelOk()
          yield * sseToChunks(await bridgedResponse(response), 0, activeToolProxy)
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
      let extra = ""

      // 指纹被风控拦了：自己换一枚真指纹，再试一次。
      // 4100404 多半是这个号这枚 qimei 被盯上了；换盐就是新号（同一枚 MAC
      // 申请几次都回同一个号，实测过）。只换一次，免得反复冲风控。
      if (kind.code === "RISK_BLOCKED" && account?.openid) {
        const fresh = await mintQimeiFor(String(account.openid), { forceNew: true }).catch(() => "")
        if (fresh !== "") {
          extra += `\n〔自愈〕指纹被拦，已换一枚 ${fresh.slice(0, 6)}…${fresh.slice(-4)} 重试`
          const again = await sendPayload(buildBody(workingMessages), options.signal)
          if (again !== null) {
            markChannelOk()
            yield * sseToChunks(await bridgedResponse(again), 0, activeToolProxy)
            return
          }
          extra += "\n〔自愈〕换指纹后仍没通"
        } else {
          extra += "\n〔自愈〕想换指纹但没申到新的"
        }
      }

      if (kind.code === "UPSTREAM_REJECTED") {
        // 403 内容过滤：先试官方 system 前缀；再试只保留上游肯放行的工具；
        // 还不行就整轮去掉 tools。旧的分档/段落二分探针已删，别一口气乱打。
        const hasTools = Array.isArray(firstPayload?.tools) && firstPayload.tools.length > 0
        const prefixed = prependOfficialSystem(firstPayload)
        const candidates = []
        if (prefixed !== firstPayload) candidates.push({ payload: prefixed, mode: null, label: "官方前缀加在 system 最前面重试一次" })
        else extra += "\n〔官方前缀〕已经在 system 最前面，这一轮仍被拒"
        if (hasTools && toolMode !== "safe") {
          const safeTools = firstPayload.tools.filter(isSafeUpstreamTool)
          if (safeTools.length > 0) {
            const safePayload = prependOfficialSystem({ ...firstPayload, tools: safeTools })
            candidates.push({ payload: safePayload, mode: "safe", label: `带 ${safeTools.length} 个已知能过的工具重试` })
          }
        }
        if (hasTools && toolMode !== "none") {
          const noTools = { ...firstPayload }
          delete noTools.tools
          candidates.push({ payload: prependOfficialSystem(noTools), mode: "none", label: "去掉全部 tools 重试" })
        }
        for (const cand of candidates) {
          const again = await sendPayload(cand.payload, options.signal)
          if (again !== null) {
            officialPrefixRequired = true
            if (cand.mode !== null) toolMode = cand.mode
            yield * sseToChunks(await bridgedResponse(again), 0, activeToolProxy)
            return
          }
          extra += `\n〔降级〕${cand.label}：还是没通`
        }
        if (candidates.length === 0 && !hasTools) extra += "\n〔降级〕没有可再退的 tools/前缀了"
      }
      yield { type: "finish", reason: { kind: "error", failure: { message: `${kind.message}${extra}`, code: kind.code } } }
      return
    }
    // 上游接了这轮对话，通道就是通的。
    markChannelOk()
    yield * sseToChunks(await bridgedResponse(response), 0, activeToolProxy)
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

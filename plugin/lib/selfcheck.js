// 一通「真问一句」的自检：往上游发一句人话（默认就一个 "0"），看它有没有回字。
//
// 为什么从「只带请求头 + ping」改成这样：那种探针通了也只说明头没问题，用户看见
// 「自检：接通了」还是不知道自己现在能不能用。发一句真话、等它回字——回字就是通，
// 没回就是不通，还顺手把**首字时间**量出来（那才是人真正感觉到的东西）。
//
// 2026-12-26 起 panel 上那一行也直接写这句结论，不再只写「接通了」。

import { CHAT_URL, llmHeaders } from "./marvis/protocol.js"
import { ensureAccount } from "./marvis/auth.js"
import { DEFAULT_MODEL, canonicalModelId } from "./marvis/consts.js"
import { gatedFetch, gateKeyOf } from "./marvis/request-gate.js"

const flat = (value, limit = 160) => String(value ?? "").replace(/\s+/g, " ").slice(0, limit)

/** 从一段 SSE 原文里挑出已经到手的 delta.content（拼起来）。 */
function contentOf(raw) {
  let out = ""
  for (const block of raw.split("\n\n")) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "" || data === "[DONE]") continue
      try {
        const json = JSON.parse(data)
        const piece = json?.choices?.[0]?.delta?.content
        if (typeof piece === "string" && piece !== "") out += piece
      } catch {
        /* 网络把一帧截在半路很正常，等下一轮拼 */
      }
    }
  }
  return out.trim()
}

/**
 * 读到第一个字为止。
 *
 * 只等到「有字」就掐掉连接——这个数跟人点发送到看见第一个字是同一个量。
 * 时间到了还没字也不硬等，把已经拿到的原文交出去。
 */
async function untilFirstText(response, t0, budgetMs = 20_000) {
  const reader = response.body?.getReader?.()
  if (reader === undefined || reader === null) {
    const raw = await response.text().catch(() => "")
    return { raw, content: contentOf(raw), ms: Date.now() - t0 }
  }
  const decoder = new TextDecoder()
  let raw = ""
  let content = ""
  let firstMs = -1
  const deadline = t0 + budgetMs
  try {
    while (Date.now() < deadline) {
      const { done, value } = await reader.read()
      if (done === true) break
      raw += decoder.decode(value, { stream: true })
      content = contentOf(raw)
      if (content !== "") {
        // 首字到了就记时间，但再收一小会儿——只报一个字像话没说完
        if (firstMs < 0) firstMs = Date.now() - t0
        if (content.length >= 24 || Date.now() - firstMs > 400) break
      }
      if (raw.length > 16_000) break
    }
  } catch {
    /* 读到一半断了，也算拿到一点 */
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 已经结束 */
    }
  }
  return { raw, content, ms: firstMs >= 0 ? firstMs : Date.now() - t0 }
}

/**
 * 跑一次真自检。
 *
 * @param {string} text 发过去的那句话，默认 "0"
 * @returns {Promise<{ok: boolean, status: number, ms: number, line: string}>}
 */
export async function selfCheck(text = "0") {
  const account = await ensureAccount().catch(() => null)
  if (account === null) return { ok: false, status: 0, ms: 0, line: "自检：还没登录，先导入凭证" }

  const slot = canonicalModelId(DEFAULT_MODEL)
  const body = JSON.stringify({
    model: slot,
    messages: [{ role: "user", content: text }],
    stream: true,
    stream_options: { include_usage: true },
    // 思考型模型会先花掉一截 tokens，给足，别让「字数用光」被当成「没回」
    max_tokens: 256,
  })

  const t0 = Date.now()
  let status = 0
  let raw = ""
  let content = ""
  let ms = 0
  try {
    const response = await gatedFetch(gateKeyOf(account), CHAT_URL, {
      method: "POST",
      headers: { ...llmHeaders(account, { model: slot }), accept: "text/event-stream" },
      body,
    })
    status = response.status
    if (response.ok) {
      // t0 从「发出之前」算起：人感觉到的是从点发送到看见字，
      // 只算「头回来之后到有字」会量出 0.0s 这种没意义的数。
      const got = await untilFirstText(response, t0)
      raw = got.raw
      content = got.content
      ms = got.ms
    } else {
      raw = await response.text().catch(() => "")
      ms = Date.now() - t0
    }
  } catch (error) {
    return {
      ok: false,
      status,
      ms: Date.now() - t0,
      line: `自检：连不上上游（${flat(error?.message ?? error, 80)}）`,
    }
  }

  const secs = (ms / 1000).toFixed(1)
  if (status >= 200 && status < 300) {
    return content !== ""
      ? { ok: true, status, ms, line: `自检：通了 · 首字 ${secs}s · 模型回「${flat(content, 20)}」` }
      : { ok: true, status, ms, line: `自检：通了 · 首字 ${secs}s · 只回了信号，没吐字` }
  }
  return {
    ok: false,
    status,
    ms,
    line: `自检：没通 · HTTP ${status} · ${secs}s · ${flat(raw, 120) || "(空回包)"}`,
  }
}

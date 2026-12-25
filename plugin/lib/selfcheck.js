// 一通「最小请求」自检：只带账号和请求头，body 里就一句 ping。
//
// 为什么需要它：手机上撞 4100406「非法请求」时，分不清是**账号/请求头/网络环境**
// 的问题，还是**这一轮拼出来的 body**（system 太长、tools 太多）的问题。
// 用最小的 body 打一次上游，答案就分成两半，不用靠猜。

import { CHAT_URL, llmHeaders } from "./marvis/protocol.js"
import { ensureAccount } from "./marvis/auth.js"
import { DEFAULT_MODEL, canonicalModelId } from "./marvis/consts.js"

const flat = (value, limit = 160) => String(value ?? "").replace(/\s+/g, " ").slice(0, limit)

/** 读流的前一小段（够看见第一帧或者够看见报错），最多 8 秒。 */
async function peek(response, budgetMs = 8000) {
  const reader = response.body?.getReader?.()
  if (reader === undefined || reader === null) {
    return await response.text().catch(() => "")
  }
  const decoder = new TextDecoder()
  let text = ""
  const deadline = Date.now() + budgetMs
  try {
    while (text.length < 320 && Date.now() < deadline) {
      const { done, value } = await reader.read()
      if (done === true) break
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    /* 读一半断了也算拿到了一点 */
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 已经结束 */
    }
  }
  return text
}

/**
 * 跑一次最小请求。
 *
 * @returns {Promise<{ok: boolean, line: string}>} line 是给人看的一句结论
 */
export async function selfCheck() {
  const account = await ensureAccount().catch(() => null)
  if (account === null) return { ok: false, line: "自检：还没登录，先导入凭证" }

  const slot = canonicalModelId(DEFAULT_MODEL)
  const body = JSON.stringify({
    model: slot,
    messages: [{ role: "user", content: "ping" }],
    stream: true,
  })

  let status = 0
  let reply = ""
  try {
    const response = await fetch(CHAT_URL, {
      method: "POST",
      headers: { ...llmHeaders(account, { model: slot }), accept: "text/event-stream" },
      body,
    })
    status = response.status
    reply = response.ok ? await peek(response) : await response.text().catch(() => "")
  } catch (error) {
    return { ok: false, line: `自检：连不上上游（${flat(error?.message ?? error, 80)}）` }
  }

  if (status >= 200 && status < 300) {
    const got = /data:\s*\{/.test(reply)
    return {
      ok: true,
      line: `自检：最小请求 HTTP ${status}，${got ? "上游开始回数据了" : `回了一小段但没看见 data（${flat(reply, 80)}）`}`,
    }
  }
  return {
    ok: false,
    line: `自检：最小请求 HTTP ${status} · ${flat(reply, 150) || "(空回包)"}`,
  }
}

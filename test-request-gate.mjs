// 闸门 + 官方 system 前缀自测（不打真网络）。
// 覆盖：并发上限、5 秒发起点窗口、按设备隔离、等待超时；
//       403 4100406 时只重发一次带官方前缀的请求（不再连打探针），通了就接着收流。
process.env.LMV_MANIFEST_READONLY = "1"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmv-gate-"))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, "marvis-mobile"), { recursive: true })
fs.writeFileSync(
  path.join(home, "marvis-mobile", "auth.json"),
  JSON.stringify({
    accounts: {
      op: {
        openid: "op",
        accessToken: "tk",
        refreshToken: "",
        guid: "guid-1234",
        loginType: "1",
        expiresAt: Date.now() + 3600_000,
        nickname: "测试",
        avatar: "",
      },
    },
    active: "op",
  }),
)

const { createRequestGate, gateConfig } = await import("./plugin/lib/marvis/request-gate.js")
const { prependOfficialSystem } = await import("./plugin/lib/marvis/system-prefix.js")
const { OFFICIAL_SYSTEM_PREFIX } = await import("./plugin/lib/marvis/official-system.js")
const { MarvisAdapter } = await import("./plugin/lib/provider.js")

const ok = []
const bad = []
function check(label, cond) {
  ;(cond ? ok : bad).push(label)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 闸门 ──────────────────────────────────────────────
{
  const g = createRequestGate({ maxConcurrent: 2, windowMs: 5000, maxStarts: 10, waitMs: 2000 })
  await g.acquire("devA")
  await g.acquire("devA")
  let third = false
  const p3 = g.acquire("devA").then(() => { third = true })
  await sleep(40)
  check("2 并发满了第 3 个排队", third === false)
  g.release("devA")
  await sleep(40)
  check("放掉一个后第 3 个立刻放行", third === true)
  await p3
  // 别的设备不排队
  let other = false
  await g.acquire("devB").then(() => { other = true })
  check("按设备隔离：devB 立刻放行", other === true)
  g.release("devA")
  g.release("devB")
}
{
  const g = createRequestGate({ maxConcurrent: 10, windowMs: 250, maxStarts: 2, waitMs: 1000 })
  const t0 = Date.now()
  await g.acquire("devW")
  g.release("devW")
  await g.acquire("devW")
  g.release("devW")
  await g.acquire("devW")
  const waited = Date.now() - t0
  check("窗口内第 3 个发起点要等到窗口滑过", waited >= 180)
  g.release("devW")
}
{
  const g = createRequestGate({ maxConcurrent: 10, windowMs: 5000, maxStarts: 1, waitMs: 60 })
  await g.acquire("devT")
  let err = null
  try {
    await g.acquire("devT")
  } catch (e) {
    err = e
  }
  check("等不到就抛 GATE_TIMEOUT", err?.code === "GATE_TIMEOUT")
  g.release("devT")
}

// 默认配置就是上游 v0.17.0 的那组数：2 并发、5 秒 2 个发起点、等 10 秒
{
  const cfg = gateConfig()
  check("默认 2 并发", cfg.maxConcurrent === 2)
  check("默认 5 秒窗口 2 个发起点", cfg.windowMs === 5000 && cfg.maxStarts === 2)
  check("默认等 10 秒", cfg.waitMs === 10000)
}

// ── 官方前缀 ──────────────────────────────────────────
{
  const payload = { model: "x", messages: [{ role: "system", content: "佳佳的系统提示" }, { role: "user", content: "嗨" }] }
  const next = prependOfficialSystem(payload)
  check("前缀加在 system 最前面", typeof next.messages[0].content === "string" && next.messages[0].content.startsWith(OFFICIAL_SYSTEM_PREFIX))
  check("原 system 原样接在后头", next.messages[0].content.endsWith("\n\n佳佳的系统提示"))
  check("不改原对象", payload.messages[0].content === "佳佳的系统提示")
  check("已经有了就不重复加", prependOfficialSystem(next) === next)
  const noSys = { model: "x", messages: [{ role: "user", content: "嗨" }] }
  check("没有 system 不动", prependOfficialSystem(noSys) === noSys)
}

// ── provider：403 → 只重发一次带官方前缀的请求 ─────────
const SSE_OK = `data: ${JSON.stringify({ choices: [{ delta: { content: "通了" } }] })}\n\n`
  + "data: [DONE]\n\n"
const calls = []
function sseResponse() {
  return new Response(
    new ReadableStream({
      start(c) {
        const enc = new TextEncoder()
        c.enqueue(enc.encode(SSE_OK))
        c.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

globalThis.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"))
  const sys = body?.messages?.find((m) => m?.role === "system")?.content ?? ""
  calls.push({ url: String(url), body, sys })
  if (calls.length === 1) {
    return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
  }
  return sseResponse()
}

const adapter = new MarvisAdapter(() => undefined)
const out = []
for await (const chunk of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "佳佳的系统提示", messages: [{ role: "user", content: "嗨" }], tools: [] })) {
  out.push(chunk)
}
check("403 后只发了 2 个请求（正主 + 前缀重试），没有探针风暴", calls.length === 2)
check("第 1 个请求 system 不带官方前缀", calls[0].sys === "佳佳的系统提示")
check("第 2 个请求 system 以官方前缀开头", calls[1].sys.startsWith(OFFICIAL_SYSTEM_PREFIX))
check("重试请求尾部还是原来的 system", calls[1].sys.endsWith("佳佳的系统提示"))
check("重试通了，正文正常吐出来", out.some((c) => c.type === "text-delta" && c.text.includes("通")))
check("重试通了，没有报错收尾", !out.some((c) => c.type === "finish" && c.reason?.kind === "error"))

// 前缀重试成功后：下一次请求直接带官方前缀，不再先吃一次 403
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"))
  const sys = body?.messages?.find((m) => m?.role === "system")?.content ?? ""
  calls.push({ url: String(url), body, sys })
  return sseResponse()
}
const beforeSticky = calls.length
const outSticky = []
for await (const chunk of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "佳佳的系统提示", messages: [{ role: "user", content: "嗨" }], tools: [] })) {
  outSticky.push(chunk)
}
check("粘性前缀：下一次只发 1 个请求", calls.length - beforeSticky === 1)
check("粘性前缀：请求 system 直接以官方前缀开头", calls[beforeSticky].sys.startsWith(OFFICIAL_SYSTEM_PREFIX))
check("粘性前缀：正常吐正文", outSticky.some((c) => c.type === "text-delta" && c.text.includes("通")))

// 已经带着前缀仍被拒：只发 1 个请求，不再重复送死，报错里写明前缀已在
const before = calls.length
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"))
  const sys = body?.messages?.find((m) => m?.role === "system")?.content ?? ""
  calls.push({ url: String(url), body, sys })
  return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), { status: 403, headers: { "content-type": "application/json" } })
}
const out2 = []
for await (const chunk of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "佳佳的系统提示", messages: [{ role: "user", content: "嗨" }], tools: [] })) {
  out2.push(chunk)
}
check("前缀也救不回来：只发 1 个请求（已带前缀，不重复送死）", calls.length - before === 1)
const fail2 = out2.find((c) => c.type === "finish" && c.reason?.kind === "error")
check("前缀也救不回来：报错里写明官方前缀已在 system 最前面", typeof fail2?.reason?.failure?.message === "string" && fail2.reason.failure.message.includes("官方前缀") && fail2.reason.failure.message.includes("已经在"))
check("重试也不通：错误码还是 UPSTREAM_REJECTED", fail2?.reason?.failure?.code === "UPSTREAM_REJECTED")

fs.rmSync(home, { recursive: true, force: true })
console.log(`通过 ${ok.length} / 失败 ${bad.length}`)
for (const b of bad) console.log("  FAIL", b)
if (bad.length > 0) process.exit(1)

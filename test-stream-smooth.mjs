// 输出流平滑自测（不打真网络）：上游把大块正文/思考一次回来时，插件切成小片、按节拍吐，
// 拼回去内容一字不差，工具调用参数不被切。
process.env.LMV_MANIFEST_READONLY = "1"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmv-smooth-"))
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

const { MarvisAdapter } = await import("./plugin/lib/provider.js")

const ok = []
const bad = []
function check(label, cond) {
  ;(cond ? ok : bad).push(label)
}

const TEXT = "江水".repeat(100)
const REASON = "思考".repeat(30)
const TOOL_ARGS = '{"a":"' + "x".repeat(80) + '"}'
const sse = [
  `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", reasoning_content: REASON } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: TEXT } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "look", arguments: TOOL_ARGS } }] } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 20 } })}\n\n`,
  "data: [DONE]\n\n",
]

globalThis.fetch = async () =>
  new Response(
    new ReadableStream({
      start(c) {
        const enc = new TextEncoder()
        for (const s of sse) c.enqueue(enc.encode(s))
        c.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )

const adapter = new MarvisAdapter(() => undefined)
const out = []
const t0 = Date.now()
for await (const chunk of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] })) {
  out.push({ ...chunk, at: Date.now() - t0 })
}

const textDeltas = out.filter((c) => c.type === "text-delta")
const reasonDeltas = out.filter((c) => c.type === "reasoning-delta")
check("正文切成多片（>=7）", textDeltas.length >= 7)
check("思考切成多片（>=2）", reasonDeltas.length >= 2)
check("正文拼回去一字不差", textDeltas.map((c) => c.text).join("") === TEXT)
check("每片正文不超过 28 字", textDeltas.every((c) => c.text.length <= 28))
check("思考拼回去一字不差", reasonDeltas.map((c) => c.text).join("") === REASON)
const blockEndText = out.find((c) => c.type === "block-end" && c.block?.type === "text")
check("block-end 的正文完整", blockEndText?.block?.text === TEXT)
const tool = out.filter((c) => c.type === "tool-call-delta")
check("工具调用参数完整、不被切", tool.map((c) => c.argumentsDelta).join("") === TOOL_ARGS)
const firstTextAt = textDeltas[0]?.at ?? -1
const lastTextAt = textDeltas.at(-1)?.at ?? -1
check("首片不等节拍", firstTextAt >= 0 && firstTextAt < 120)
check("正文按节拍吐出（有跨度）", lastTextAt - firstTextAt >= 60)
check("有 finish（tool-calls）", out.some((c) => c.type === "finish" && c.reason?.kind === "tool-calls"))
check("有 usage", out.some((c) => c.type === "usage"))

fs.rmSync(home, { recursive: true, force: true })
console.log(`通过 ${ok.length} / 失败 ${bad.length}`)
for (const b of bad) console.log("  FAIL", b)
if (bad.length > 0) process.exit(1)

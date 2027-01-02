// 文本桥自测（不打真网络）：工具请求被摊成纯文本，响应里的 <tool_call> 还原回 tool_calls。
process.env.LMV_MANIFEST_READONLY = "1"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmv-bridge-"))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, "marvis-mobile"), { recursive: true })
fs.writeFileSync(
  path.join(home, "marvis-mobile", "auth.json"),
  JSON.stringify({
    accounts: { op: { openid: "op", accessToken: "tk", refreshToken: "", guid: "guid-1234", loginType: "1", expiresAt: Date.now() + 3600_000, nickname: "测试", avatar: "" } },
    active: "op",
  }),
)

const { MarvisAdapter } = await import("./plugin/lib/provider.js")

const ok = []
const bad = []
const check = (label, cond) => { (cond ? ok : bad).push(label) }

const tools = [
  { name: "pwsh", description: "run a command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "grep", description: "search files", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
]

function sseOf(payloads) {
  const chunks = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`)
  chunks.push("data: [DONE]\n\n")
  return new Response(
    new ReadableStream({ start(c) { const enc = new TextEncoder(); for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

const seenBodies = []
const BS = String.fromCharCode(92)
globalThis.fetch = async (url, init) => {
  const b = JSON.parse(String(init?.body ?? "{}"))
  seenBodies.push(b)
  // 模型按文本桥协议把工具调用写在正文里（路径带单反斜杠，模拟 Windows 场景）
  const text = "查一下。\n\n" + "<tool_" + "call>{\"name\":\"pwsh\",\"arguments\":{\"command\":\"cd E:" + BS + "文档\"}}" + "</tool_" + "call>"
  return sseOf([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ])
}

const adapter = new MarvisAdapter(() => undefined)
const out = []
for await (const c of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "佳佳的系统提示", messages: [{ role: "user", content: "翻一下" }], tools })) {
  out.push(c)
}

const sent = seenBodies[0]
check("只发了一个请求", seenBodies.length === 1)
check("上游没收到 tools 字段", !Array.isArray(sent.tools) || sent.tools.length === 0)
const sys = sent.messages.find((m) => m.role === "system")
check("system 固定 Hello", sys?.content === "Hello")
const firstUser = sent.messages.find((m) => m.role === "user")
check("工具目录折进了前置 user", typeof firstUser?.content === "string" && firstUser.content.includes("text bridge") && firstUser.content.includes("pwsh"))
check("原 system 也留在前置 user 里", typeof firstUser?.content === "string" && firstUser.content.includes("佳佳的系统提示"))

const toolDeltas = out.filter((c) => c.type === "tool-call-delta")
check("正文里的调用被还原成工具调用", toolDeltas.length === 1 && toolDeltas[0].name === "pwsh")
const args = toolDeltas.map((c) => c.argumentsDelta).join("")
check("非法转义的参数被修回来、路径完整", args.includes("cd E:") && args.includes("文档"))
const blockEnd = out.filter((c) => c.type === "block-end").find((c) => c.block?.type === "tool-call")
check("工具块收尾带 name/arguments", blockEnd?.block?.name === "pwsh" && blockEnd.block.arguments.includes("文档"))
const textOut = out.filter((c) => c.type === "text-delta").map((c) => c.text).join("")
check("正文里不再残留原始标签", !textOut.includes("<tool_call>") && textOut.includes("查一下"))
check("finish 是 tool-calls", out.some((c) => c.type === "finish" && c.reason?.kind === "tool-calls"))

fs.rmSync(home, { recursive: true, force: true })
console.log(`通过 ${ok.length} / 失败 ${bad.length}`)
for (const b of bad) console.log("  FAIL", b)
if (bad.length > 0) process.exit(1)

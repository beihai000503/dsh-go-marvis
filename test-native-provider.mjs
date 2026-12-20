// 适配器层的原生看图自测（不打真网络，fetch 换成假的上游）。
//
// 验三件事：
//   ① 图片块真的变成了 image_url（data URL），文字块照旧；
//   ② 上游回 400 时**自动退回**老路：第二次请求里是 `Saved attachments: <路径>`；
//   ③ 退回之后状态落盘，下一轮直接走老路，不会每轮都拿图去撞墙。
//
// DSH_HOME 必须在 import 之前定好（auth.js 在 import 那一刻就把家目录算死了）。

process.env.LMV_MANIFEST_READONLY = "1"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmv-native-"))
process.env.DSH_HOME = home

// 假账号：有效期给足，ensureAccount 就不会去续期（不然第一跳会被当成聊天请求）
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

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])
const pngFile = path.join(home, "shot.png")
fs.writeFileSync(pngFile, PNG)

const { MarvisAdapter } = await import("./plugin/lib/provider.js")
const N = await import("./plugin/lib/native-images.js")

const ok = []
const bad = []
function check(label, cond) {
  ;(cond ? ok : bad).push(label)
}

function sse() {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "看见了" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\n`,
    "data: [DONE]\n\n",
  ]
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

function fail400() {
  return new Response(JSON.stringify({ code: 3000101, msg: "invalid content part" }), {
    status: 400,
    headers: { "content-type": "application/json" },
  })
}

const attachments = { imageHostPath: () => pngFile }
const messages = [
  { role: "user", content: [{ type: "text", text: "看看这个" }, { type: "image", attachment: { attachmentId: "sha256:aa", mediaType: "image/png" } }] },
]

async function run(responses) {
  const seen = []
  const queue = [...responses]
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: init?.body === undefined ? null : String(init.body) })
    const next = queue.shift()
    if (next === undefined) throw new Error("没准备够响应")
    return next()
  }
  const adapter = new MarvisAdapter(() => attachments)
  const chunks = []
  for await (const chunk of adapter.stream({ model: "deepseek-v4.1-flash-external", system: "sys", messages, tools: [] })) {
    chunks.push(chunk)
  }
  return { seen, chunks }
}

function contentOf(body) {
  return JSON.parse(body).messages
}

// ── ① 上游接图：一轮就过，payload 里是 image_url ─────────────
N.enableNativeImages()
let r = await run([sse])
check('只发了一次请求', r.seen.length === 1)
let wire = contentOf(r.seen[0].body)
const userMsg = wire.find((m) => m.role === "user")
check('user 消息变成分块数组', Array.isArray(userMsg.content))
check('里面有 image_url', userMsg.content.some((p) => p.type === "image_url"))
const part = userMsg.content.find((p) => p.type === "image_url")
check('data URL 是 png base64', part.image_url.url.startsWith("data:image/png;base64,"))
const txt = userMsg.content.find((p) => p.type === "text")
check('原话还在', txt !== undefined && txt.text === "看看这个")
check('没有退化成路径文字', !JSON.stringify(wire).includes("Saved attachments"))
check('正常出 finish', r.chunks.some((c) => c.type === "finish"))
check('之后仍是原生', N.nativeImagesEnabled() === true)

// ── ② 上游拒图：自动退回路径那一路，这一轮照样过去 ────────────
N.enableNativeImages()
r = await run([fail400, sse])
check('退回时发了两次请求', r.seen.length === 2)
const retry = contentOf(r.seen[1].body)
const retryUser = retry.find((m) => m.role === "user")
check('第二次请求里是路径文字', JSON.stringify(retryUser).includes("Saved attachments"))
check('第二次请求里没有 image_url', !JSON.stringify(retry).includes("image_url"))
check('退回之后这一轮有 finish', r.chunks.some((c) => c.type === "finish"))
check('原生被关掉了', N.nativeImagesEnabled() === false)
check('关掉的原因写在状态里', fs.readFileSync(path.join(home, "marvis-mobile", "vision-native.json"), "utf8").includes("400"))

// ── ③ 关着的时候：直接走老路，不再拿图撞墙 ───────────────────
r = await run([sse])
check('第二次只发一次', r.seen.length === 1)
const offWire = contentOf(r.seen[0].body)
check('关着时直接是路径', JSON.stringify(offWire).includes("Saved attachments"))
check('关着时没有图', !JSON.stringify(offWire).includes("image_url"))

// ── ④ 没有附件服务时不能崩，也不能把 base64 塞上去 ──────────
N.enableNativeImages()
const adapterNoAtt = new MarvisAdapter(() => undefined)
globalThis.fetch = async () => sse()
const out = []
for await (const c of adapterNoAtt.stream({ model: "m", messages, tools: [] })) out.push(c)
check('没有附件服务也能出 finish', out.some((c) => c.type === "finish"))

fs.rmSync(home, { recursive: true, force: true })
console.log(`通过 ${ok.length} / 失败 ${bad.length}`)
for (const b of bad) console.log("  FAIL", b)
if (bad.length > 0) process.exit(1)

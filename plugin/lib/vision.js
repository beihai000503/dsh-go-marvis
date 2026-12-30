// 视觉槽位通道 —— 把图交给腾讯的鱼里的视觉模型（HY-Vision-2.0-instruct），拿回一段中文。
//
// 定位（0.9.0，2026-12-20 起）：**备用**。主模型现在自己吃 image_url，图直接发过去就行
// （见 native-images.js）。这条路留在两处用到：
//   ① 上游哪天对带图的请求回 400/413，适配器自动退回「路径 + 这个通道」；
//   ② 模型自己判断想再细看某张图（工具名 znvs_look）。
// 换句话说：通道没废，只是不再挡在每一轮前面。
//
// 跟电脑端那份 vision 是同一套思路，区别只有两处：
//   ① 账号从本插件自己的 auth.json 取（不读电脑端那份）；
//   ② 协议头用本插件的 protocol.js。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { readAccount } from "./marvis/auth.js"
import { VISION_SLOT, models, BASE } from "./marvis/consts.js"
import { llmHeaders } from "./marvis/protocol.js"
import { gatedFetch, gateKeyOf } from "./marvis/request-gate.js"

const CHAT_URL = `${BASE}/v1/chat/completions`
/** 上游对单次请求体有上限，粗估 10MB 够用，超了先压。 */
const MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_OUTPUT = 2000
const HARD_MAX_OUTPUT = 8000

/** 卡片上的显示名（回话时告诉模型它看的是什么）。 */
export const VISION_LABEL = (models().find((m) => m.slot === VISION_SLOT) ?? {}).name ?? "HY-Vision-2.0-instruct"

/** 按文件头认格式，别信扩展名（harness 的附件对象本身没有扩展名）。 */
export function sniffMime(buf) {
  if (buf === null || buf === undefined || typeof buf.length !== "number") return ""
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png"
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg"
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  if (buf.length >= 6) {
    const head = buf.toString("latin1", 0, 6)
    if (head === "GIF87a" || head === "GIF89a") return "image/gif"
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp"
  return ""
}

/** 读一张图转成 data URL。返回 ok:false 时 reason 是给人看的一句话。 */
export function readImageAsDataUrl(filePath) {
  let buf
  try {
    buf = fs.readFileSync(filePath)
  } catch (error) {
    const code = error?.code
    if (code === "ENOENT") return { ok: false, reason: `找不到这个文件：${filePath}` }
    if (code === "EISDIR") return { ok: false, reason: `这是个文件夹，不是图片：${filePath}` }
    if (code === "EACCES") return { ok: false, reason: `没权限读这张图：${filePath}` }
    return { ok: false, reason: `读不了：${error?.message ?? error}` }
  }
  if (buf.length === 0) return { ok: false, reason: "文件是空的" }
  if (buf.length > MAX_BYTES) {
    return { ok: false, reason: `图太大了（${(buf.length / 1048576).toFixed(1)}MB），先压到 10MB 以内再看` }
  }
  const mime = sniffMime(buf)
  if (mime === "") return { ok: false, reason: "这不是认识的图片格式（只认 PNG / JPEG / WebP / GIF）" }
  if (mime === "image/gif") return { ok: false, reason: "GIF 上游不收，先转成 PNG 或 JPEG 再看" }
  if (mime === "image/bmp") return { ok: false, reason: "BMP 上游不收，先转成 PNG 再看" }
  return { ok: true, mime, dataUrl: `data:${mime};base64,${buf.toString("base64")}`, bytes: buf.length }
}

/** attachments 目录里要翻的那几处。 */
function attachmentRoots() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
  return [
    // harness 自己落图的地方：<sha256 前两位>/<digest>
    path.join(home, "attachments", "v1", "objects"),
    // 贴图桥自己倒出来的路径（对象缺失时的那份拷贝）
    path.join(home, "attachments", "vision-paths"),
  ]
}

/**
 * 找最近落盘的图片附件。用户粘贴/发送的图，harness 会存进
 * <DSH_HOME>/attachments/v1/objects/<前两位>/<sha256>，没有扩展名，
 * 按修改时间倒序挑，再用文件头确认确实是图。
 */
export function latestAttachments(limit = 8) {
  const files = []
  const walk = (dir, depth) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth > 0) walk(full, depth - 1)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const st = fs.statSync(full)
        if (st.size === 0) continue
        files.push({ path: full, bytes: st.size, mtime: st.mtime.toISOString(), t: st.mtimeMs })
      } catch {
        /* 跳过坏文件 */
      }
    }
  }
  for (const root of attachmentRoots()) walk(root, 2)
  files.sort((a, b) => b.t - a.t)
  const out = []
  const seen = new Set()
  for (const f of files) {
    if (out.length >= limit) break
    if (seen.has(f.path)) continue
    seen.add(f.path)
    let head
    try {
      const fd = fs.openSync(f.path, "r")
      head = Buffer.alloc(16)
      fs.readSync(fd, head, 0, 16, 0)
      fs.closeSync(fd)
    } catch {
      continue
    }
    if (sniffMime(head) === "") continue
    out.push({ path: f.path, bytes: f.bytes, mtime: f.mtime })
  }
  return out
}

function accountReady(account) {
  return account !== null && account !== undefined && account.openid !== "" && account.accessToken !== ""
}

function upstreamHint(status) {
  // 403 是网关风控（4100406「非法请求」），不是凭证过期——别让人白跑一趟重新登录。
  if (status === 401) return "凭据过期了，去「鱼·额度」面板点一次检查通道，或者重新登录"
  if (status === 403) return "上游网关这一下拒了（风控），等几秒再试一次"
  if (status === 429) return "上游限流了，等会儿再看"
  if (status === 413) return "图太大，少给两张或先压一下"
  return ""
}

/** 真正打上游的那一步，单张和批量共用。 */
async function ask({ account, reads, prompt, maxTokens, signal, timeoutMs }) {
  const payload = {
    model: VISION_SLOT,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: prompt }, ...reads.map((r) => ({ type: "image_url", image_url: { url: r.dataUrl } }))],
      },
    ],
    max_tokens: Math.max(1, Math.min(HARD_MAX_OUTPUT, Number(maxTokens) || DEFAULT_MAX_OUTPUT)),
    stream: false,
  }

  const t0 = Date.now()
  let res
  try {
    res = await gatedFetch(gateKeyOf(account), CHAT_URL, {
      method: "POST",
      headers: { ...llmHeaders(account, { model: VISION_SLOT }), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, reason: `连不上视觉上游：${error?.message ?? error}` }
  }

  const raw = await res.text().catch(() => "")
  if (!res.ok) {
    let msg = raw.slice(0, 300)
    try {
      const j = JSON.parse(raw)
      msg = String(j?.error?.message || j?.error || msg)
    } catch {
      /* 非 JSON 就用原文 */
    }
    const hint = upstreamHint(res.status)
    return { ok: false, reason: `视觉上游拒绝（HTTP ${res.status}）：${msg}${hint === "" ? "" : `｜${hint}`}` }
  }

  let json
  try {
    json = JSON.parse(raw)
  } catch {
    return { ok: false, reason: "上游回的不是 JSON，看不懂" }
  }
  const content = json?.choices?.[0]?.message?.content
  const text = typeof content === "string" ? content.trim() : ""
  const finish = json?.choices?.[0]?.finish_reason
  // 上游判"敏感"时也会回 HTTP 200 + 一段客气话。那不是它看见的东西，
  // 不掐掉的话模型会把"暂时无法提供相关信息"当成图里的内容。
  if (finish === "sensitive") {
    return { ok: false, reason: "有图被上游的安全检查挡了（不是没读懂，是它不肯看）。换张图，或者把要紧的地方截出来" }
  }
  if (text === "") return { ok: false, reason: "上游回了空内容（可能图被拦了，或者模型没读懂）" }
  const truncated = finish === "length"
  return {
    ok: true,
    text: truncated ? `${text}\n\n（……说到这儿被输出长度卡断了，要看更多就再问细一点）` : text,
    bytes: reads.reduce((sum, r) => sum + r.bytes, 0),
    count: reads.length,
    ms: Date.now() - t0,
    model: VISION_LABEL,
  }
}

/** 一次看多张：同一个请求把图全带上，让模型对照着说。 */
export async function analyzeImages({ account, filePaths, question = "", maxTokens, signal }) {
  const list = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim() !== "") : []
  if (list.length === 0) return { ok: false, reason: "没给图" }
  if (!accountReady(account)) return { ok: false, reason: "还没登录腾讯的鱼，先登录再让 ZNVS 看图" }

  const reads = []
  for (const p of list) {
    const r = readImageAsDataUrl(p)
    if (r.ok !== true) return { ok: false, reason: `第 ${reads.length + 1} 张没读成：${r.reason}` }
    reads.push(r)
  }
  const totalBytes = reads.reduce((sum, r) => sum + r.bytes, 0)
  if (totalBytes > MAX_BYTES) {
    return { ok: false, reason: `这几张加起来 ${(totalBytes / 1048576).toFixed(1)}MB，超了 10MB，少给两张` }
  }

  const ask0 = String(question ?? "").trim()
  const prompt =
    ask0 === ""
      ? `一共 ${reads.length} 张图，按顺序看：每张图里是什么、有哪些文字、界面或画面结构什么样，用中文说完整。文字能认出来的就一字不差地抄下来，标好是第几张。`
      : `一共 ${reads.length} 张图，按顺序看，回答这个问题：${ask0}\n\n（要求：用中文答，标好结论来自第几张；只讲图里真看得到的，文字能认出来的一字不差抄下来，认不清就说认不清，别猜。）`

  return ask({ account, reads, prompt, maxTokens, signal, timeoutMs: 120000 })
}

/** 让视觉模型看一张图。 */
export async function analyzeImage({ account, filePath, question = "", maxTokens, signal }) {
  if (!accountReady(account)) return { ok: false, reason: "还没登录腾讯的鱼，先登录再让 ZNVS 看图" }
  const read = readImageAsDataUrl(filePath)
  if (read.ok !== true) return read

  const ask0 = String(question ?? "").trim()
  const prompt =
    ask0 === ""
      ? "把这张图看清楚：图里是什么、有哪些文字、界面或画面结构是什么样，用中文说完整。文字能认出来的就一字不差地抄下来。"
      : `${ask0}\n\n（要求：用中文答，只讲图里真看得到的；文字能认出来的一字不差地抄下来，认不清就说认不清，别猜。）`

  const r = await ask({ account, reads: [read], prompt, maxTokens, signal, timeoutMs: 90000 })
  if (r.ok === true) r.mime = read.mime
  return r
}

/** 用当前登录的账号看（省得调用方每次自己取）。 */
export async function lookWithCurrentAccount(opts) {
  const account = readAccount()
  if (account === null) return { ok: false, reason: "还没登录腾讯的鱼，先登录再让 ZNVS 看图" }
  return analyzeImages({ ...opts, account })
}

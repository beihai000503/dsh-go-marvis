// 原生看图 —— 图直接当图片发给上游（2026-12-20 起主模型自己能看了）。
//
// 背景：0.8.x 那会儿主模型（deepseek-v4-1-flash-261017）是纯文本的，
// harness 的 read_image 直接拒，所以图一律先换成 `Saved attachments: <路径>`，
// 再让模型自己调 jiajia_look 走视觉槽位换回文字。
//
// 现在上游那几路 flash 都吃图了（2026-12-20 实测：发一张写着 Q7X4-913 的图，
// deepseek-v4.1-flash-external 原样读回来，走的就是 image_url 这一格）。
// 所以反过来：**图片优先直传**，还看不成的那些再退回老路。
//
// 这一层管两件事：
//   ① 把 harness 交下来的图片块 / 当文件发上来的图，翻成 OpenAI 的
//      `{type:"image_url", image_url:{url:"data:image/png;base64,…"}}`。
//   ② 记一笔「原生这条路通不通」。上游哪天不认图了（400/413），
//      provider 会把它关掉一段时间，期间自动走 `Saved attachments` + jiajia_look，
//      免得每轮都拿一张图去撞墙，让人以为是自己号坏了。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { looksLikeImage, resolveFilePath, resolveImagePath } from "./attachment-path.js"
import { sniffMime } from "./vision.js"

/** 单张上限：上游对大图不友好，超了退回路径那条路（让视觉槽位去压）。 */
const MAX_ONE_BYTES = 8 * 1024 * 1024
/** 一轮合计上限：多图一轮塞太多，请求体和延迟都会炸。 */
const MAX_TOTAL_BYTES = 20 * 1024 * 1024
/** 关掉原生之后，隔多久再试一次。别永久钉死——上游随时可能修好。 */
const DISABLE_TTL_MS = 6 * 3600_000

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function stateFile() {
  return path.join(dshHome(), "marvis-mobile", "vision-native.json")
}

/** { disabledAt, until, reason }；没关过就是 null。 */
let state
let loaded = false

/**
 * 同步读状态：`stream()` 里是同步问「开不开」的，异步读会把时序搞乱。
 * 读不出来（没文件、坏 JSON、没权限）一律当「没关过」——不能因为一个状态
 * 文件把看图整个挡了。
 */
function loadState() {
  if (loaded) return state
  loaded = true
  try {
    const raw = JSON.parse(readFileSync(stateFile(), "utf8"))
    if (raw !== null && typeof raw === "object" && raw.until !== undefined) {
      state = { disabledAt: Number(raw.disabledAt ?? 0) || 0, until: Number(raw.until ?? 0) || 0, reason: String(raw.reason ?? "") }
    } else {
      state = null
    }
  } catch {
    state = null
  }
  return state
}

/** 同步写：状态很小，而且进程退出前必须落盘（异步写会丢在关机那一刻）。 */
function saveState() {
  try {
    const file = stateFile()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(state ?? {}, null, 2), "utf8")
  } catch {
    /* 写不进去就只在内存里记着，不影响这一轮 */
  }
}

/** 现在走不走原生直传。 */
export function nativeImagesEnabled() {
  const current = loadState()
  if (current === null) return true
  if (current.until > Date.now()) return false
  // 过期了：试着开回来
  state = null
  loaded = true
  saveState()
  return true
}

/** 给面板看的一句话。 */
export function visionMode() {
  const current = loadState()
  if (current !== null && current.until > Date.now()) {
    return { native: false, reason: current.reason || "上游没接住图", until: current.until }
  }
  return { native: true, reason: "", until: 0 }
}

export function disableNativeImages(reason) {
  const now = Date.now()
  state = { disabledAt: now, until: now + DISABLE_TTL_MS, reason: String(reason ?? "").slice(0, 160) }
  loaded = true
  saveState()
}

export function enableNativeImages() {
  state = null
  loaded = true
  saveState()
}

/** 读文件 → data URL；不是图、太大、读不到都返回 null（交回调用方走老路）。 */
async function fileToImagePart(filePath) {
  if (typeof filePath !== "string" || filePath === "") return null
  let buf
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile() || st.size === 0 || st.size > MAX_ONE_BYTES) return null
    buf = await fs.readFile(filePath)
  } catch {
    return null
  }
  const mime = sniffMime(buf)
  // 上游只认这几种；GIF / BMP 老路上是明确拒的，这里也别塞过去。
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") return null
  return {
    part: { type: "image_url", image_url: { url: `data:${mime};base64,${buf.toString("base64")}` } },
    bytes: buf.length,
  }
}

/**
 * 单个块 → 图片 part。不是图（真发了个 zip、或者被 offload 了）返回 null。
 *
 * @returns {Promise<{part: object, bytes: number}|null>}
 */
export async function imagePartOf(attachments, block, signal) {
  if (block === null || block === undefined || typeof block !== "object") return null
  if (block.type !== "image" && block.type !== "file") return null
  if (block.offloaded === true) return null
  let filePath = ""
  if (block.type === "image") {
    filePath = await resolveImagePath(attachments, block.attachment, signal)
  } else {
    filePath = await resolveFilePath(attachments, block.attachment, signal)
    if (!(await looksLikeImage(filePath))) return null
  }
  return fileToImagePart(filePath)
}

/**
 * 把一轮消息里的图换成 image_url。只动 user 消息（别的角色本来就不该带图）。
 *
 * @returns {{messages: any[], images: number, bytes: number}} 没有图时 messages 原样返回
 */
export async function hydrateMessages(messages, attachments, signal) {
  if (!Array.isArray(messages) || attachments === undefined || attachments === null) {
    return { messages, images: 0, bytes: 0 }
  }
  let images = 0
  let bytes = 0

  const next = []
  for (const message of messages) {
    if (message?.role !== "user" || !Array.isArray(message?.content)) {
      next.push(message)
      continue
    }
    const blocks = []
    let changed = false
    for (const block of message.content) {
      if (block?.type !== "image" && block?.type !== "file") {
        blocks.push(block)
        continue
      }
      if (bytes >= MAX_TOTAL_BYTES) {
        blocks.push({ type: "text", text: "（这轮的图太多了，后面几张没随这一轮发出去）" })
        changed = true
        continue
      }
      const hit = await imagePartOf(attachments, block, signal)
      if (hit === null) {
        // 拿不到就别把它变成一句"图没发成"——原样留着，让 pathify 那条老路接手。
        blocks.push(block)
        continue
      }
      if (bytes + hit.bytes > MAX_TOTAL_BYTES) {
        blocks.push({ type: "text", text: "（这张图太大，没随这一轮发出去）" })
        changed = true
        continue
      }
      blocks.push(hit.part)
      images += 1
      bytes += hit.bytes
      changed = true
    }
    next.push(changed ? { ...message, content: blocks } : message)
  }
  const touched = next.some((m, i) => m !== messages[i])
  return { messages: touched ? next : messages, images, bytes }
}

// 附件 → 本机文件路径。
//
// 为什么要单独一个文件：贴图桥（vision-bridge.js）和 provider（provider.js）
// 都要把「图」变成一句 `Saved attachments: <路径>`，两边都得会算路径；
// 放一处，免得各写一套、哪天对不上。
//
// 两条来源：
//   · 图片块（image）：attachments.imageHostPath(ref) 直接给宿主路径。
//   · 文件块（file）：用户从输入框「+」里选的图，App 有时按文件交上来，
//     走 attachments.fileHostPath(ref)，再读头 16 字节确认它真是图。

import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { sniffMime } from "./vision.js"

/** 模型看到的那行前缀。改这里等于改提示词，别乱动。 */
export const SAVED_PREFIX = "Saved attachments: "

const MEDIA_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function digestOf(ref) {
  return String(ref?.attachmentId ?? "").replace(/^sha256:/, "").replace(/[^a-z0-9]/gi, "_")
}

/** 图片块的本机路径；没这个后端就自己倒一份出来。拿不到返回 ""。 */
export async function resolveImagePath(attachments, ref, signal) {
  try {
    const hostPath = attachments?.imageHostPath?.(ref)
    if (typeof hostPath === "string" && hostPath !== "") return hostPath
  } catch {
    /* 没这个后端，走下面自己写 */
  }
  const leaf = digestOf(ref)
  if (leaf === "") return ""
  const file = path.join(dshHome(), "attachments", "vision-paths", `${leaf}${MEDIA_EXT[ref?.mediaType] ?? ".png"}`)
  try {
    await fs.access(file)
    return file
  } catch {
    /* 还没写过 */
  }
  try {
    const stored = await attachments.readImage(ref, signal)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, stored.data)
    return file
  } catch {
    return ""
  }
}

/** 文件块的本机路径；拿不到返回 ""。 */
export async function resolveFilePath(attachments, ref, signal) {
  try {
    const hostPath = attachments?.fileHostPath?.(ref)
    if (typeof hostPath === "string" && hostPath !== "") return hostPath
  } catch {
    /* 走下面 */
  }
  const leaf = digestOf(ref)
  if (leaf === "") return ""
  const name = String(ref?.name ?? "").replace(/[^\w.\-]/g, "_")
  const file = path.join(dshHome(), "attachments", "vision-paths", "files", leaf, name === "" ? "file" : name)
  try {
    await fs.access(file)
    return file
  } catch {
    /* 还没写过 */
  }
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const stream = await attachments?.readFileStream?.(ref, signal)
    if (stream === undefined || stream === null) return ""
    const chunks = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    await fs.writeFile(file, Buffer.concat(chunks))
    return file
  } catch {
    return ""
  }
}

/** 这个文件是不是图（读头 16 字节按魔术数认，别信扩展名）。 */
export async function looksLikeImage(filePath) {
  if (typeof filePath !== "string" || filePath === "") return false
  try {
    const fd = await fs.open(filePath, "r")
    try {
      const head = Buffer.alloc(16)
      const { bytesRead } = await fd.read(head, 0, 16, 0)
      return sniffMime(head.subarray(0, bytesRead)) !== ""
    } finally {
      await fd.close()
    }
  } catch {
    return false
  }
}

/** 内容里有没有「可能是图」的块（图片块，或当文件发上来的）。 */
export function contentHasImageish(content) {
  return Array.isArray(content) && content.some((block) => block?.type === "image" || block?.type === "file")
}

/**
 * 把一个图片块 / 文件块翻成模型能看的那行字。
 *
 * @returns 文字块；不是图（比如真发了个 zip）就返回 null，交回调用方原样处理。
 */
export async function attachmentBlockText(attachments, block, signal) {
  if (block?.type === "image") {
    if (block.offloaded === true) return { type: "text", text: "（这张图被省略了，没进这一轮）" }
    const filePath = await resolveImagePath(attachments, block.attachment, signal)
    if (filePath === "") return { type: "text", text: "（这张图没能落到本机，看不了了）" }
    return { type: "text", text: `${SAVED_PREFIX}${filePath}` }
  }
  if (block?.type === "file") {
    const filePath = await resolveFilePath(attachments, block.attachment, signal)
    if (!(await looksLikeImage(filePath))) return null
    return { type: "text", text: `${SAVED_PREFIX}${filePath}` }
  }
  return null
}

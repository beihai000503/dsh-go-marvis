// 403 内容过滤兜底：把官方 Marvis system prompt 放到请求 system 的最前面。
// 移植自 zhuweiyou/magpie-marvis v0.16.0（src/marvis/system-prefix.mjs）。
//
// 实测（上游作者 2026-12-28）：部分微信账号对自定义 system 返回 4100406；
// 官方模板放在最前面、后面再接自定义 persona / 客户端 system，照样 200。
// 这里只改 system 文本，不动其它字段。

import { OFFICIAL_SYSTEM_PREFIX, OFFICIAL_SYSTEM_MARKER } from "./official-system.js"

function prefixedText(text) {
  if (typeof text !== "string" || !text.trim()) return null
  if (text.trimStart().startsWith(OFFICIAL_SYSTEM_MARKER)) return null
  return `${OFFICIAL_SYSTEM_PREFIX}\n\n${text}`
}

function firstTextBlock(blocks) {
  if (!Array.isArray(blocks)) return -1
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]
    if (block && block.type === "text" && typeof block.text === "string") return i
  }
  return -1
}

/**
 * 给第一条 system 追加官方模板前缀。
 *
 * 手机插件发出去的是 OpenAI chat 形状（messages[] 里第一条 role:"system"）。
 * 另外两种（Anthropic 顶层 system、Responses 的 instructions）顺手留着，
 * 以后换形状不用重写。
 *
 * @param {any} body JSON.parse 后的请求体
 * @returns {any} 改过的**新对象**，或原对象（没有 system / 空 system / 已经是官方开头）
 */
export function prependOfficialSystem(body) {
  if (!body || typeof body !== "object") return body

  if (Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i += 1) {
      const message = body.messages[i]
      if (!message || message.role !== "system") continue

      if (typeof message.content === "string") {
        const next = prefixedText(message.content)
        if (next === null) return body
        const messages = body.messages.slice()
        messages[i] = { ...message, content: next }
        return { ...body, messages }
      }

      if (Array.isArray(message.content)) {
        const blockIndex = firstTextBlock(message.content)
        if (blockIndex < 0) return body
        const next = prefixedText(message.content[blockIndex].text)
        if (next === null) return body
        const content = message.content.slice()
        content[blockIndex] = { ...content[blockIndex], text: next }
        const messages = body.messages.slice()
        messages[i] = { ...message, content }
        return { ...body, messages }
      }

      return body
    }
  }

  if (typeof body.instructions === "string") {
    const next = prefixedText(body.instructions)
    if (next === null) return body
    return { ...body, instructions: next }
  }

  if (typeof body.system === "string") {
    const next = prefixedText(body.system)
    if (next === null) return body
    return { ...body, system: next }
  }

  if (Array.isArray(body.system)) {
    const blockIndex = firstTextBlock(body.system)
    if (blockIndex < 0) return body
    const next = prefixedText(body.system[blockIndex].text)
    if (next === null) return body
    const system = body.system.slice()
    system[blockIndex] = { ...system[blockIndex], text: next }
    return { ...body, system }
  }

  return body
}

// 把消息里的图换成「Saved attachments: <本机路径>」。
//
// 单拎出来，是因为两个地方都要用它：
//   · native-images.js 转不动的图（太大 / 读不到 / offload 了）留在原地，由这里换成路径；
//   · provider.js 在原生直传被上游拒（400/413）之后，整轮退回这条老路。
// 两边共用一个实现，行为才不会各说各话。

import { attachmentBlockText, contentHasImageish } from "./attachment-path.js"

/**
 * 深层冻结。跟 harness 自带的 deepFreeze 一个脾气：
 * AbortSignal 必须留着可变，否则取消信号会被冻死；循环引用要能扛住。
 */
export function deepFreeze(value) {
  const seen = new WeakSet()
  const pending = [{ kind: "visit", node: value }]
  while (pending.length > 0) {
    const task = pending.pop()
    if (task === undefined) continue
    if (task.kind === "property") {
      pending.push({ kind: "visit", node: task.source[task.key] })
      continue
    }
    const node = task.node
    if (node === null || typeof node !== "object") continue
    if (node instanceof AbortSignal) continue
    if (seen.has(node)) continue
    seen.add(node)
    Object.freeze(node)
    for (const key of Object.keys(node)) {
      pending.push({ kind: "property", source: node, key })
    }
  }
  return value
}

/** 改写过的那条：有 id 的是已落库消息，字段一个都不能丢；没有的就按新用户消息拼。 */
export function freezeRewritten(message, content) {
  if (message?.id === undefined) return { role: "user", content }
  return deepFreeze({ ...message, content })
}

/** 这批消息里有没有「可能是图」的块。 */
export function messagesHaveImageish(messages) {
  return Array.isArray(messages) && messages.some((message) => contentHasImageish(message?.content))
}

/**
 * 把一轮消息里的图片块（含当文件发上来的图）换成路径文字。
 *
 * @returns 换过就是新数组；一处都没换（或者里面根本没有真的图）返回 null。
 */
export async function pathifyMessages(messages, attachments, signal) {
  if (!Array.isArray(messages) || attachments === undefined || attachments === null) return null
  let changed = false
  const next = await Promise.all(
    messages.map(async (message) => {
      if (!contentHasImageish(message?.content)) return message
      const blocks = await Promise.all(
        message.content.map(async (block) => {
          if (block?.type !== "image" && block?.type !== "file") return block
          const text = await attachmentBlockText(attachments, block, signal)
          if (text === null) return block
          changed = true
          return text
        }),
      )
      return freezeRewritten(message, blocks)
    }),
  )
  return changed ? next : null
}

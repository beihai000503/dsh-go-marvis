// 贴图准入 + 备用通道的提示词。
//
// ★ 0.9.0（2026-12-20）起，图是**直传**的：适配器把图片块换成 image_url 发给上游，
//   主模型自己看得见。所以这里不再改写消息——原来那层 `Saved attachments: <路径>`
//   的桥（0.8.x 给纯文本模型用的）现在只剩一个身份：**上游不接图时的退路**。
//
// 这一层现在只管两件小事：
//   ① 准入：给自己这条路由的 inputModalities 补上 "image"。
//      不补的话 App 会自作主张把图改成 FileBlock（那句「当前模型未声明支持图片，
//      已按文件发送」就是它干的），适配器就连图片块都拿不到。适配器自己也声明了
//      一份，这里是双保险：有些宿主先问 resolveModelInfo 再决定怎么交附件。
//   ② 提示词：图中途没直传成功时，模型会看见一行 `Saved attachments: <路径>`，
//      得告诉它那是真文件、调 znvs_look 去看，而不是张嘴编。
//
// 真要改「哪张图怎么发」，去 native-images.js；真要看图，去 vision.js。

import { SAVED_PREFIX } from "./attachment-path.js"
import { deepFreeze, pathifyMessages } from "./pathify.js"
import { ROUTE } from "./route.js"

export { SAVED_PREFIX, pathifyMessages }
export const VISION_SECTION = "local-marvis:vision-look"

/** cordis 的"原对象"符号，用 Symbol.for 拿，免得为了一个符号去依赖整个 cordis。 */
const CORDIS_ORIGINAL = Symbol.for("cordis.original")

function unwrapService(value) {
  if (value === null || typeof value !== "object") return value
  const target = value[CORDIS_ORIGINAL]
  return target ?? value
}

function visionSectionText() {
  return [
    "这个会话的模型能直接看图：用户发来的图片会作为图片交给你。",
    `万一某一轮图没直传成功，你会看到一行 \`Saved attachments: <本机路径>\`——那是一个真实存在的图片文件，不是图里的内容。`,
    `看到这一行就调 znvs_look（ZhaPi Neural Vision System，中文名扎啤神经视觉系统，外部视觉仪器，不是你的名字）：image 传这行去掉 "${SAVED_PREFIX.trimEnd()}" 前缀之后的路径，question 写你真正想弄清楚的东西（哪儿报错、按钮在哪、这上面写的什么）。`,
    "一轮里有好几张这种行，就用 znvs_look 的 images 参数一次给全，让它对照着说；别一张一张分那么多次。",
    "别假装自己看见过——没调 znvs_look 之前，你只知道本机有这么一个文件。",
    "看到图是图片本身的时候，直接看就行，不用调 znvs_look。",
  ].join(" ")
}

/** 装准入壳。 */
export function installVisionBridge(ctx) {
  const disposers = []
  try {
    const llm = unwrapService(ctx.llm)
    if (llm !== null && llm !== undefined && typeof llm.resolveModelInfo === "function") {
      const original = llm.resolveModelInfo.bind(llm)
      const wrapped = async (provider, model, signal) => {
        const info = await original(provider, model, signal)
        // 只补自己这条路由。别的提供方是真是假我们不知道，乱补会把图塞给
        // 纯文本上游，换一个 400。
        if (provider !== ROUTE) return info
        if (typeof ctx.get === "function" && ctx.get("attachments") === undefined) return info
        const current = Array.isArray(info?.inputModalities) ? info.inputModalities : []
        if (current.includes("image")) return info
        const next = { ...info, inputModalities: [...current, "image"] }
        return Object.isFrozen(info) ? deepFreeze(next) : next
      }
      llm.resolveModelInfo = wrapped
      disposers.push(() => {
        if (llm.resolveModelInfo === wrapped) llm.resolveModelInfo = original
      })
    }
  } catch {
    /* 补不上就补不上：适配器自己也声明了能收图，只是少了这一道而已 */
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
}

/**
 * 系统提示里那段规矩单独装。
 *
 * 为什么不并进 installVisionBridge：`systemPrompt` 是个独立服务，插件顶层没声明
 * 它（声明了就得整包依赖它，别的宿主上会起不来）。所以让 index.js 用
 * `ctx.inject(['systemPrompt'], …)` 只在有这个服务时才挂。
 *
 * @returns {() => void} 卸载
 */
export function installVisionPrompt(ctx) {
  try {
    const prompt = ctx.systemPrompt
    if (prompt === null || prompt === undefined || typeof prompt.section !== "function") return () => {}
    const dispose = prompt.section({
      name: VISION_SECTION,
      order: 118,
      text: () => visionSectionText(),
    })
    return typeof dispose === "function" ? dispose : () => {}
  } catch {
    return () => {}
  }
}

// 贴图桥 —— 让纯文本模型也能"收到"图片。
//
// 为什么需要这一层：
//   ① harness 在 prompt 准入时就拦——`resolveModelInfo(provider, model)` 返回的
//      inputModalities 里没有 'image' 的话，App 那句
//      「当前模型未声明支持图片，已按文件发送」就会出来，图被改成 FileBlock
//      交上去，连图片块都见不着。
//   ② 就算放过，图片块进历史后会转成 image_url 发给纯文本模型，上游 400。
//
// 做法：
//   · 给 `llm.resolveModelInfo` 套一层壳，把自己这条路由（marvis）的
//     inputModalities **补上** "image"——这样 App 才肯把图存成图片块。
//     ⚠ 电脑上那套是"摘掉"，手机上正好反过来：摘掉等于告诉 App
//     「这模型连图都不认识」，它就把图当文件发了。
//   · 在 `llm/stream` 上把图片块（含当文件发上来的图）换成一串文字
//     `Saved attachments: <本机路径>`，模型拿到的只是路径，再自己调 jiajia_look。
//   · 顺手把 read_image 挡掉，告诉模型改用 jiajia_look。
//   · 系统提示里加一段，教模型见到那行文字该怎么办。
//
// 第二道保险在 provider.js 的 stream() 里：适配器真正发请求前再换一遍。
// 少一层都不会把 base64 塞给纯文本上游。

import { ROUTE } from "./route.js"
import { SAVED_PREFIX } from "./attachment-path.js"
import { deepFreeze, messagesHaveImageish, pathifyMessages } from "./pathify.js"

export { SAVED_PREFIX, pathifyMessages }
export const VISION_SECTION = "local-marvis:vision-look"

/** cordis 的"原对象"符号，用 Symbol.for 拿，免得为了一个符号去依赖整个 cordis。 */
const CORDIS_ORIGINAL = Symbol.for("cordis.original")

/** 已经换过的那几份 options，防止重入时自己咬自己。 */
const rewrittenOptions = new WeakSet()

function unwrapService(value) {
  if (value === null || typeof value !== "object") return value
  const target = value[CORDIS_ORIGINAL]
  return target ?? value
}

function freezeLike(template, next) {
  if (!Object.isFrozen(template)) return next
  return deepFreeze(next)
}

function visionSectionText() {
  return [
    "这个会话的模型可能看不了图。看不了的时候，用户发来的图片会变成一行文字 `Saved attachments: <本机路径>`——那是一个真实存在的图片文件。",
    `看到这一行，就调 jiajia_look：image 传这行去掉 "${SAVED_PREFIX.trimEnd()}" 前缀之后的路径，question 写你真正想弄清楚的东西（哪儿报错、按钮在哪、这上面写的什么）。`,
    "一轮里有好几张图，就用 jiajia_look 的 images 参数一次给全，让它对照着说；别一张一张分那么多次。",
    "别假装自己看见过——没调 jiajia_look 之前，你只知道本机有这么一个文件。",
    "能直接看图的模型身上不会出现这行文字，那就当这条不存在。",
    "不要调 read_image——纯文本路由上它必定被拒。",
  ].join(" ")
}

/** 装壳前的模型查询。要不要把图换掉，得按这份真值判，不能自己骗自己。 */
let rawResolver = null

export function installVisionBridge(ctx) {
  const disposers = []
  let originalResolve = null

  // ① 准入放松：把自己这条路由补成"能收图"
  try {
    const llm = unwrapService(ctx.llm)
    if (llm !== null && llm !== undefined && typeof llm.resolveModelInfo === "function") {
      const original = llm.resolveModelInfo.bind(llm)
      originalResolve = original
      rawResolver = original
      const wrapped = async (provider, model, signal) => {
        const info = await original(provider, model, signal)
        // 只补自己这条路由。别的提供方是真是假我们不知道，乱补会把图塞给
        // 纯文本上游，换一个 400。他们那边照旧按文件发，桥一样认得出图。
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
        if (originalResolve === original) originalResolve = null
        if (rawResolver === original) rawResolver = null
      })
    }
  } catch {
    /* 补不上就补不上，至少还有 jiajia_look 能手动看 */
  }

  // ② 发请求前把图片块换成路径
  try {
    if (typeof ctx.on === "function") {
      const dispose = ctx.on("llm/stream", (options, next) => {
        return (async function* () {
          const attachments = typeof ctx.get === "function" ? ctx.get("attachments") : undefined
          if (attachments === undefined || rewrittenOptions.has(options) || !messagesHaveImageish(options?.messages)) {
            yield* next()
            return
          }
          // 自己这条路由就算真选了视觉模型也发不出图：harness 交下来的是
          // `{type:'image', attachment:{attachmentId}}`，没有适配器要的 url。
          // 所以 marvis 一律走路径那条路，别管它声明了什么。
          let capable = false
          if (options.provider !== ROUTE) {
            try {
              const raw = originalResolve ?? ctx.llm.resolveModelInfo.bind(ctx.llm)
              const info = await raw(options.provider, options.model, options.signal)
              capable = Array.isArray(info?.inputModalities) && info.inputModalities.includes("image")
            } catch {
              capable = false
            }
          }
          if (capable) {
            yield* next()
            return
          }
          const messages = await pathifyMessages(options.messages, attachments, options.signal)
          if (messages === null) {
            yield* next()
            return
          }
          const rewritten = freezeLike(options, { ...options, messages })
          rewrittenOptions.add(rewritten)
          yield* ctx.llm.stream(rewritten)
        })()
      })
      if (typeof dispose === "function") disposers.push(dispose)
    }
  } catch {
    /* 装不上就算了，provider.js 那边还有一道 */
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

/**
 * 当前这次调用真正走的是哪个 provider/model。
 * 实际请求的模型是会话请求头里那份路由（agent.session.requestHeader().config）优先，
 * agent.options 兜底。
 */
export function routedModel(agent) {
  let routed
  try {
    routed = agent?.session?.requestHeader?.()?.config
  } catch {
    routed = undefined
  }
  const provider = routed?.provider ?? agent?.options?.provider
  const model = routed?.model ?? agent?.options?.model
  if (provider === undefined || model === undefined) return undefined
  return { provider, model }
}

/**
 * 这条路由到底吃不吃图。
 *
 * marvis 一律 false——就算选了视觉槽位，harness 也不会把图交到适配器手上，
 * 图是走 `Saved attachments:` + jiajia_look 那条路的。
 */
export async function routeAcceptsImage(llm, agent, signal) {
  const route = routedModel(agent)
  if (route === undefined) return false
  if (route.provider === ROUTE) return false
  const ask = rawResolver ?? (llm === undefined || llm === null ? null : llm.resolveModelInfo?.bind(llm))
  if (ask === null || ask === undefined) return false
  let info
  try {
    info = await ask(route.provider, route.model, signal)
  } catch {
    return false
  }
  return Array.isArray(info?.inputModalities) && info.inputModalities.includes("image")
}

/** read_image 在纯文本路由上的挡板文案。 */
export function readImageDenyReason(filePath) {
  const target = String(filePath ?? "").trim() || "<图片路径>"
  return `read_image 现在用不了（主模型不吃图）。改成调 jiajia_look，image 传 "${target}"（真实路径，别带 "${SAVED_PREFIX.trimEnd()}" 前缀），就能拿到文字描述。`
}

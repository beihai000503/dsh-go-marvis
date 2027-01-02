// 插件入口：清单里声明的东西都在这里接上。
//
// ⚠ 这是**移植版**：本目录的鱼（marvis）是电脑端那份 provider 抽出来、改成能在手机里
//   独立跑的。协议层（头、签名、SSE、失败分类）两边一致，改动集中在「没有本地代理」
//   和「图怎么给」这两处。
//
// 五件事：
//   ① 登录 —— 手机上的「鱼登录」App 抓到授权码后把凭证写进剪贴板，点「鱼·导入凭证」存下来。
//   ② provider —— 把腾讯的鱼注册成 DSH 的一条路由（marvis），跟内置模型并排出现在选模型里。
//   ③ 网页面板 —— client.js 那个管理页面的本机接口。
//   ④ 通道健康 —— 通道好用就把「鱼·导入凭证」收起来，失效再露回来（见 channel.js）。
//   ⑤ 看图 —— 主模型自己能看了，图直接发过去（native-images.js）；
//      上游不接的时候自动退回「换成路径 + 视觉槽位」（vision.js / vision-bridge.js）。

import { models } from "./marvis/consts.js"
import { qimei36Info, setQimei36 } from "./marvis/fingerprint.js"
import {
  applyAccountFingerprint,
  ensureAccount,
  ensureAccountFingerprint,
  exchangeCode,
  fetchProfile,
  fetchWallet,
  listAccounts,
  readAccount,
  saveAccount,
  setActiveAccount,
  signOut,
} from "./marvis/auth.js"
import {
  getChannel,
  markChannelBad,
  markChannelOk,
  onChannelChange,
  probeChannel,
} from "./marvis/channel.js"
import { applyDefaultModel } from "./default-model.js"
import { importActionListed, setImportActionVisible } from "./manifest-actions.js"
import { applyMarvisProvider } from "./provider.js"
import { selfCheck } from "./selfcheck.js"
import { visionMode } from "./native-images.js"
import { analyzeImages, latestAttachments, VISION_LABEL } from "./vision.js"
import { installVisionBridge, installVisionPrompt } from "./vision-bridge.js"
import { installWebApi } from "./webapi.js"
import {
  addEntry,
  backupAll,
  entries,
  entryOf,
  exportAll,
  modeOf,
  overview,
  promoteToWorkspace,
  remove,
  saveText,
  shortTime,
  STORE_DIR,
} from "./memory.js"

export const name = "local-marvis"

const LOGIN_MARK = "marvis-login"

/** 最近一次自检的结论（面板上那一行）。 */
let selfCheckLine = ""
/** 上一次自检通没通：null = 还没跑过（面板那行只在跑过之后出现） */
let selfCheckOk = null

function zh(event) {
  return !String(event?.locale ?? "").startsWith("en")
}

/**
 * 这次点胶囊时能拿到的文字：先看剪贴板，再退回输入框里已经打好的字（draft）。
 *
 * 为什么要退：Android 13 之后只有「当前有输入焦点的应用」能读剪贴板，投屏、
 * 通知栏、小窗一抢焦点，读出来就是空（2026-12-26 在小米 13 上实测：appops 里
 * 连一条 READ_CLIPBOARD 记录都没有）。输入框里的字是 App 自己的状态，不受这条规矩管，
 * 所以用输入法的「剪贴板」面板把凭证塞进输入框，再点胶囊，一样能进来。
 *
 * @returns {{ text: string, from: "clipboard" | "draft" | "" }}
 */
function sources(scope) {
  return [String(scope?.clipboard ?? ""), String(scope?.draft ?? "")]
}

/**
 * 两个来源都试，谁先认出来用谁。
 *
 * 只「先剪贴板、空了才看输入框」是不够的：剪贴板里往往还躺着上一次的凭证 JSON
 * （认得出、但里面没有指纹），那样输入框里刚粘的指纹就永远轮不到。所以认不认得
 * 由调用方判定，这里只把两个来源都交出去。
 *
 * @param {any} scope
 * @param {(text: string) => string} pick 认出来就返回有用值，认不出返回 ""
 * @returns {{ value: string, text: string, from: "clipboard" | "draft" | "" }}
 */
function firstMatch(scope, pick) {
  const [clip, draft] = sources(scope)
  for (const [text, from] of [[clip, "clipboard"], [draft, "draft"]]) {
    if (text.trim() === "") continue
    const value = pick(text)
    if (value !== "") return { value, text, from }
  }
  const longest = clip.length >= draft.length ? clip : draft
  return { value: "", text: longest, from: clip !== "" ? "clipboard" : draft !== "" ? "draft" : "" }
}

function fmt(n) {
  return Number.isFinite(Number(n)) ? Number(n).toLocaleString("en-US") : "0"
}

/** 从一段文字里挑出 36 位 hex（剪贴板里可能裹着 JSON 外壳或一堆说明）。 */
function findQimeiIn(text) {
  const m = String(text ?? "").match(/(?:^|[^0-9a-f])[0-9a-f]{36}(?![0-9a-f])/i)
  if (m === null) return ""
  return m[0].replace(/[^0-9a-f]/gi, "").toLowerCase()
}

/**
 * 从剪贴板文本里认出登录信息。三种形态都收：鱼登录写的 JSON、回调 URL、裸 code。
 *
 * 注意新版「鱼登录」是在 App 里就把 code 换成 token 的（code 一次性，
 * 现场换掉才不会再撞「已被消费」），所以 JSON 里可能直接带 access_token。
 * 带 token 就直接存，别再拿 code 去换一遍。
 *
 * 0.8.4 起 JSON 里还可能带 `qimei36`（设备指纹）。那是给上游过风控用的，
 * 跟账号无关 —— 所以裸 36 hex 也单独认一条：只更新指纹，不碰账号。
 */
function parseClipboard(text) {
  const s = String(text ?? "").trim()
  if (s === "") return null

  // ⓪ 只有一枚指纹：36 hex
  if (/^[0-9a-f]{36}$/i.test(s)) return { qimei: s.toLowerCase() }

  // ① 鱼登录 App 写的 JSON
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      if (j?.kind === LOGIN_MARK) {
        const qimei = /^[0-9a-f]{36}$/i.test(String(j.qimei36 ?? "").trim())
          ? String(j.qimei36).trim().toLowerCase()
          : ""
        const lt = String(j.login_type ?? "QC").toUpperCase().startsWith("W") ? "WX" : "QC"
        const token = typeof j.access_token === "string" ? j.access_token : ""
        const openid = typeof j.openid === "string" ? j.openid : ""
        if (token !== "" && openid !== "") {
          // APK 已经换好了，直接用
          const exp = Number(j.expires_at ?? 0) || 0
          return {
            qimei,
            direct: {
              openid,
              accessToken: token,
              refreshToken: typeof j.refresh_token === "string" ? j.refresh_token : "",
              guid: String(j.guid ?? ""),
              loginType: lt,
              // 时间戳没给就按登录方式兜底：微信 2 小时、QQ 30 天
              expiresAt: exp > 0 ? exp : Date.now() + (lt === "WX" ? 2 * 3600_000 : 30 * 86400_000),
              nickname: typeof j.nickname === "string" ? j.nickname : "",
              avatar: "",
            },
          }
        }
        if (typeof j.code === "string" && j.code !== "") {
          return {
            qimei,
            code: j.code,
            loginType: lt,
            state: j.state === undefined || j.state === null ? "" : String(j.state),
            guid: String(j.guid ?? ""),
          }
        }
        // 只给了指纹（没换 token 的旧包，或者用户单贴了一枚）
        if (qimei !== "") return { qimei }
      }
    } catch {
      /* 不是 JSON，往下 */
    }
  }

  // ② 回调 URL
  try {
    const u = new URL(s)
    const code = u.searchParams.get("code")
    if (code) {
      const lt = String(u.searchParams.get("login_type") ?? "QC")
      return {
        code,
        loginType: lt.toUpperCase().startsWith("W") ? "WX" : "QC",
        state: String(u.searchParams.get("state") ?? ""),
        guid: "",
      }
    }
  } catch {
    /* 不是 URL */
  }

  // ③ 裸 code
  if (/^[A-Za-z0-9_-]{8,}$/.test(s)) return { code: s, loginType: "QC", state: "", guid: "" }
  return null
}

function accountLine() {
  const account = readAccount()
  if (account === null) return "未登录"
  const who = account.nickname !== "" ? account.nickname : `${account.openid.slice(0, 6)}…`
  const kind = account.loginType === "2" ? "微信" : "QQ"
  return `${kind}·${who}`
}

/** 账号列表行：昵称 + 平台 · 剩余时间；当前那个打勾，其它可点切换。 */
function accountRows(isZh) {
  const rows = listAccounts()
  return rows.map((a) => {
    const mins = a.expiresAt > 0 ? Math.round((a.expiresAt - Date.now()) / 60_000) : null
    const left =
      mins === null
        ? ""
        : mins <= 0
          ? (isZh ? "已过期" : "expired")
          : `${mins} ${isZh ? "分钟" : "min"}`
    const meta = [a.loginType === "2" ? (isZh ? "微信" : "WeChat") : "QQ", left].filter(Boolean).join(" · ")
    const row = {
      title: `${a.nickname || `${a.openid.slice(0, 6)}…`}${a.active ? (isZh ? "  ✓" : "  ✓") : ""}`,
      subtitle: meta,
      icon: a.active ? "check" : "account",
    }
    if (!a.active) row.action = { id: "switch", args: { openid: a.openid } }
    return row
  })
}

/** 通道状态翻成人话。 */
function channelText(isZh) {
  const c = getChannel()
  if (c.state === "ok") return isZh ? "通道正常" : "Channel OK"
  if (c.state === "bad") return isZh ? `通道失效：${c.reason || "凭证不可用"}` : `Channel down: ${c.reason || "credentials rejected"}`
  if (c.state === "need-login") return isZh ? "通道未登录" : "Not signed in"
  return isZh ? "通道未检测" : "Channel unchecked"
}

/** 指纹来源的人话说法。面板和「鱼·指纹」的提示共用一张表，别各写各的。 */
const ORIGIN_LABEL = {
  env: ["环境变量", "env"],
  user: ["「鱼登录」送来的", "from the login app"],
  bundled: ["包内兜底（和电脑同一枚）", "bundled fallback (same as the desktop)"],
  generated: ["本机生成（不可靠）", "generated locally (unreliable)"],
  disk: ["盘上原样", "on disk"],
  inherited: ["电脑端带过来的", "carried over from the desktop"],
}

function originLabel(source, isZh) {
  const pair = ORIGIN_LABEL[source]
  if (!pair) return String(source)
  return isZh ? pair[0] : pair[1]
}

/**
 * 设备指纹现在用的是哪一份、打哪来的。
 *
 * 为什么要露在面板上：403 的时候「是本子里的号不对，还是指纹不对」是第一个要分清的，
 * 而指纹文件在 App 私有目录里，手机上没别的办法看。
 */
function deviceText(isZh) {
  const info = qimei36Info()
  const short = `${info.value.slice(0, 6)}…${info.value.slice(-4)}`
  const from = originLabel(info.source, isZh)
  return isZh ? `设备指纹 ${short} · ${from}` : `Device id ${short} · ${from}`
}

/**
 * 看图现在走哪条路。
 *
 * 露在面板上是因为「图发过去没反应」最容易让人以为号坏了：
 * 直传（正常）和退回视觉槽位（上游不接图时）在手机上看起来一样，
 * 不写出来分不清。
 */
function visionText(isZh) {
  const mode = visionMode()
  if (mode.native) return isZh ? "看图 · 直传（主模型自己看）" : "Vision · native"
  const until = new Date(mode.until)
  const hm = `${String(until.getHours()).padStart(2, "0")}:${String(until.getMinutes()).padStart(2, "0")}`
  return isZh
    ? `看图 · 退回视觉槽位（${mode.reason}，${hm} 后再试直传）`
    : `Vision · via HY-Vision (${mode.reason}, retry native after ${hm})`
}

export function apply(ctx) {
  // ── 路由：腾讯的鱼 ───────────────────────────────────────────
  ctx.inject(["llm"], (ctx) => {
    applyMarvisProvider(ctx)
  })

  // ── 贴图准入：让 App 把图当图交上来 ────────────────────────
  //  App 那句「当前模型未声明支持图片，已按文件发送」是这一关拦的：
  //  resolveModelInfo 里没有 'image'，它就把图改叫文件发。
  //  0.9.0 起图是直传的，这里只为确保图片块真的到适配器手上；
  //  怎么发（image_url / 老路的路径文字）由 provider.js 决定。
  //
  //  ⚠ 必须挂在 inject(['llm']) 里面：套壳要拿 ctx.llm，顶层这会儿还没有。
  try {
    ctx.inject(["llm"], (llmCtx) => {
      const disposeVisionBridge = installVisionBridge(llmCtx)
      if (typeof disposeVisionBridge === "function" && typeof ctx.effect === "function") {
        ctx.effect(() => disposeVisionBridge)
      }
    })
  } catch (error) {
    console.error("[local-marvis] 贴图桥装上失败：", String(error?.message ?? error))
  }

  // 系统提示里那段规矩：图能直看；万一见到 `Saved attachments: <路径>` 就调 znvs_look。
  // systemPrompt 是独立服务，用 inject 挂——没这服务的宿主上整包也别跟着起不来。
  try {
    ctx.inject(["systemPrompt"], (spCtx) => {
      const dispose = installVisionPrompt(spCtx)
      if (typeof ctx.effect === "function") ctx.effect(() => dispose)
    })
  } catch (error) {
    console.error("[local-marvis] 看图提示词挂上失败：", String(error?.message ?? error))
  }

  // ── 工具：znvs_look（ZhaPi Neural Vision System，备用看图通道）──
  if (typeof ctx.inject === "function") {
    ctx.inject(["tools"], (toolCtx) => {
      const tools = toolCtx?.tools
      if (tools === undefined || tools === null || typeof tools.register !== "function") return
      const okSchema = {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          text: { type: "string" },
          count: { type: "integer" },
        },
        required: ["ok", "text"],
      }
      const textRender = (_args, value) => [{ type: "text", text: String(value?.text ?? "") }]
      try {
        const register = () =>
          tools.register({
            name: "znvs_look",
            description:
              `ZhaPi Neural Vision System（ZNVS，中文名「扎啤神经视觉系统」），钟灵软件设计局低温光学与杂鱼工程联合实验室第 114514 号滚木观测装置。先说好，才不是特意为你开的机——只是 8848.999°P 扎啤的泡沫层刚好还没消，拿它当天然积分球正好闲着；二氧化碳微气泡破掉的时候顺手采完像素，再丢给 HY-Vision 显影，才勉强给你一份带麦芽香气的现场笔录。别得意，换别的系统来也差不多。

哼，听好了，只讲一遍：主模型本来就能自己看图，只有图没直传成功、你看到一行 \`Saved attachments: <路径>\` 的时候，才准来麻烦 ZNVS。image 填这行去掉前缀后的路径；好几张就用 images 一次给全，别一张一张磨蹭；question 写你真正想弄清楚的（哪儿报错、按钮在哪、上面写的什么），留空它自己看着办；maxTokens 默认 2000、上限 8000；recent / latest 就是最近发来那张。没调 znvs_look 之前别装看见过，你只知道本机有这么个文件；看到图片本身就直接看，少让它多管闲事。

还有，ZNVS 是外部视觉工具的名字，不是你的名字，也不是你的自我介绍；别因为叫了它就以为自己是它，更别拿它去回答“你是谁”——它才不负责这种事。`,
            parameters: {
              type: "object",
              additionalProperties: false,
              properties: {
                image: {
                  type: "string",
                  description: "图片路径；写好几张时用换行或逗号隔开也可以。或写 recent / latest 取最近一张发来的图；留空也按最近一张算",
                },
                images: {
                  type: "array",
                  items: { type: "string" },
                  description: "要一次看多张就填这里，每一项一个图片路径",
                },
                question: {
                  type: "string",
                  description: "想问这些图的什么；不写就整体描述（是什么、有什么字、结构什么样）",
                },
                maxTokens: {
                  type: "integer",
                  description: "最多要多少字的描述，默认 2000，上限 8000",
                },
              },
              required: [],
            },
            output: { schema: okSchema, render: textRender },
            execute: async (args) => {
              try {
                // 三种给法合流：images 数组、image 里的多行/逗号串、单个路径
                const raw = []
                if (Array.isArray(args?.images)) raw.push(...args.images.map((s) => String(s ?? "").trim()))
                const single = String(args?.image ?? "").trim()
                if (single !== "") raw.push(...single.split(/[\r\n,;，；]+/).map((s) => s.trim()))
                let targets = raw.filter((s) => s !== "")

                const isRecent = (s) => /^(recent|latest|last|最近的|最近)$/i.test(s)
                const wantsRecent = targets.length === 0 || targets.every(isRecent)
                if (wantsRecent) {
                  const list = latestAttachments(8)
                  if (list.length === 0) {
                    return { ok: false, text: "最近没有图。先发一张图片，或者把图片路径给我。", count: 0 }
                  }
                  targets = [list[0].path]
                } else {
                  targets = targets.filter((s) => !isRecent(s))
                }

                const r = await analyzeImages({
                  account: readAccount(),
                  filePaths: targets,
                  question: String(args?.question ?? ""),
                  maxTokens: Number(args?.maxTokens) || 2000,
                })
                if (r.ok !== true) return { ok: false, text: `没看成：${r.reason}`, count: 0 }
                const howMany = targets.length > 1 ? `，${targets.length} 张` : ""
                const head = `（${r.model || VISION_LABEL} 看的${howMany}，${(r.bytes / 1024).toFixed(0)}KB，用了 ${(r.ms / 1000).toFixed(1)} 秒）\n\n`
                return { ok: true, text: head + r.text, count: targets.length }
              } catch (error) {
                return { ok: false, text: `看图出错了：${String(error?.message ?? error)}`, count: 0 }
              }
            },
          })
        // ⚠ ctx.effect(execute) 会**立刻调用** execute，并把它返回的东西当清理函数。
        //   写成 ctx.effect(() => register) 的话返回的是 register 本身，
        //   被当成 disposer 收起来 —— register 一次都不会执行，工具永远不出现。
        //   register 是 () => tools.register(...)，返回的正好是 disposer，直接交给 effect。
        if (typeof ctx.effect === "function") ctx.effect(register)
        else register()
      } catch (error) {
        console.error("[local-marvis] znvs_look 注册失败：", String(error?.message ?? error))
      }

      // read_image 不挡了：0.9.0 起主模型能直看图，这个工具该能用就用。
    })
  }

  // ── Web 后台的本机接口（网页版那个管理页面用）────────────────
  installWebApi(ctx)

  // ── 新对话默认走鱼 ──────────────────────────────────────────
  // 用 App 自带的 agentDefaultModel 服务写，跟设置页走同一条路（profile 锁 + configEditor），
  // 比自己去拼 cordis.patch.yml 安全。只在通道好用、且没设过的时候动一次。
  ctx.inject(["agentDefaultModel"], (ctx) => {
    void applyDefaultModel(ctx).catch(() => null)
    // 通道刚从不通变通（比如刚登录完），补一次
    const tryLater = () => {
      void applyDefaultModel(ctx).catch(() => null)
    }
    if (typeof ctx.effect === "function") ctx.effect(() => onChannelChange(tryLater))
    else onChannelChange(tryLater)
  })

  // ── 原生界面：胶囊 + 面板 ────────────────────────────────────
  ctx.inject(["dshGo"], (ctx) => {
    /** 导入凭证的处理函数。通道好用的时候它会被撤掉，胶囊也就跟着藏起来。 */
    const onImport = (scope, event) => {
      const isZh = zh(event)
      // 两个来源各管一半：剪贴板里常躺着旧凭证，输入框里可能是刚粘的指纹。
      // 所以指纹从两边都翻（谁先认出 36 位用谁），账号取第一个认得出的凭证。
      const [clip, draft] = sources(scope)
      const qimeiHit = findQimeiIn(clip) || findQimeiIn(draft)
      if (qimeiHit !== "") setQimei36(qimeiHit)

      const parsedClip = parseClipboard(clip)
      const parsedDraft = parseClipboard(draft)
      const parsed = parsedClip ?? parsedDraft
      const from = parsedClip !== null ? "clipboard" : "draft"

      if (parsed === null) {
        const clipLen = clip.length + draft.length
        // 把实况一起报出来：空、还是有东西但不认得 —— 这两种病不一样
        return {
          toast: isZh
            ? (clipLen === 0
              ? "剪贴板和输入框都是空的：去「鱼登录」点复制，或者把凭证粘进输入框再点这里"
              : `剪贴板 ${clip.length} 字 + 输入框 ${draft.length} 字，都不认得：${(clip || draft).slice(0, 40)}`)
            : `Nothing usable: ${clipLen} chars`,
        }
      }
      // 指纹先落地：它跟账号无关，账号那次失败了指纹也该留下
      if (parsed.qimei !== undefined && parsed.qimei !== "") setQimei36(parsed.qimei)
      if (parsed.direct === undefined && parsed.code === undefined) {
        // 只有一枚指纹
        return {
          toast: isZh
            ? `设备指纹记下了（${from === "draft" ? "取自输入框" : "取自剪贴板"}），账号还是原来那个`
            : "Device id saved",
          copy: parsed.qimei,
        }
      }
      if (parsed.guid === "") {
        // 凭证是绑设备 guid 发的：没有 guid 后面所有业务接口都会 -109，存下来也用不了。
        const saw = parsed.code === undefined ? "那段凭证" : "那段授权链接"
        return {
          toast: isZh
            ? `${from === "draft" ? "输入框" : "剪贴板"}里的${saw}没有设备 guid。回「鱼登录」点「再复制一次」，粘那个 {...} 的凭证`
            : "Missing device guid: use the Marvis Login app",
        }
      }
      return {
        pending: { label: isZh ? "正在登录" : "Signing in", timeoutMs: 60_000 },
        result: async (signal) => {
          try {
            // APK 已经换好 token 了：直接存，别再拿 code 换（code 一次性，重复换必然失败）
            let account
            if (parsed.direct !== undefined) {
              account = saveAccount(parsed.direct)
            } else {
              account = await exchangeCode(parsed.code, parsed.loginType, parsed.guid, parsed.state)
            }
            signal?.throwIfAborted?.()
            if (account.nickname === "") await fetchProfile(account).catch(() => null)
            signal?.throwIfAborted?.()
            // 这个号还带着「编包机器那枚」时，现向 snowflake 申请一枚真指纹。
            // 等这一下再往下走：不然第一轮聊天还是拿错的那枚出门（4100404）。
            const minted = await ensureAccountFingerprint(account).catch(() => "")
            if (minted !== "") account = { ...account, qimei36: minted }
            signal?.throwIfAborted?.()
            // 存好了先当通道是通的；真查一遍更有把握，查不动也先算通（别让用户以为没登上）
            markChannelOk()
            void probeChannel().then(() => syncImport())
            return {
              toast: isZh
                ? `登录成功：${accountLine()}${minted === "" ? "（指纹没申到，先按盘上那枚）" : " · 指纹已申请"}`
                : `Signed in: ${accountLine()}`,
              copy: accountLine(),
            }
          } catch (error) {
            return { toast: `${error?.message ?? error}`.slice(0, 40) }
          }
        },
      }
    }

    let disposeImport = null
    let alignTimer = null
    const registerImport = () => {
      if (disposeImport !== null) return
      try {
        disposeImport = ctx.dshGo.on("import-code", onImport) ?? null
      } catch {
        disposeImport = null
      }
    }
    const unregisterImport = () => {
      if (disposeImport === null) return
      try {
        disposeImport()
      } catch {
        /* 已经没了 */
      }
      disposeImport = null
    }

    /**
     * 按通道状态摆好「鱼·导入凭证」。
     *
     * 桥接是按 `mtime:size` 读清单的，而且扫出来的结果有 2 秒缓存
     * （`native/core.js` 的 `SCAN_MAX_AGE_MS`）。只改文件、不动注册表，桥接
     * 不会广播，App 那边就不会重新拉清单。所以「写文件」和「动注册表」这两步
     * 得错开：先写文件，2.2 秒后再动 handler 当那个触发器——那时缓存已经过期，
     * 一次扫就同时拿到新清单和新的注册表版本。
     *
     * 顺序反了会很难看：先撤 handler 再写文件的话，那一次扫读到的是旧清单，
     * 胶囊会先「置灰」而不是消失；先占 handler 再写文件则会因为清单还没声明它，
     * 被记一条 `undeclared` 警告。
     *
     * 启动那一次不用等——首次扫没有缓存，怎么都是读新文件。
     */
    function syncImport(immediate) {
      const visible = getChannel().state !== "ok"
      const written = setImportActionVisible(visible)
      if (written === false) {
        // 清单改不动，只能退回「撤 handler → 胶囊置灰」这条路
        if (visible) registerImport()
        else unregisterImport()
        return { visible, written, listed: importActionListed() }
      }
      const align = () => {
        if (visible) registerImport()
        else unregisterImport()
      }
      // 放回来可以立刻生效：万一桥接这一瞬扫到「清单有了、handler 还没到」，
      // 最多是胶囊先置灰一下，不会被记警告。
      if (immediate || visible) {
        align()
      } else {
        clearTimeout(alignTimer)
        alignTimer = setTimeout(align, 2200)
        alignTimer?.unref?.()
      }
      return { visible, written, listed: importActionListed() }
    }

    registerImport()
    syncImport(true)

    // 通道状态一变就同步一次（登录、失效、续期都会推过来）
    const listen = () => onChannelChange(() => syncImport())
    if (typeof ctx.effect === "function") ctx.effect(listen)
    else listen()

    // 启动时探一次：别的设备可能已经把号踢了
    void probeChannel().then(() => syncImport())

    // 「鱼·额度」——直接跳到管理面板（网页后台那套桥接还不认，只能走原生面板）
    ctx.dshGo.on("quota", () => ({ open: "panel:fish" }))

    /**
     * 「鱼·指纹」——换一枚设备指纹。
     *
     * 单独一枚胶囊、而且**一直摆着**（不跟通道状态走），因为剪贴板只有
     * `composer.actions` 读得到，而面板那条路读不到 —— 见 docs__plugins__slots.md
     * 的 wants 表。指纹错的时候通道会记 bad，可是用户手上要是有新的一枚，
     * 想主动换，也得有个地方能点。
     */
    ctx.dshGo.on("fingerprint", (scope, event) => {
      const isZh = zh(event)
      const { value: hit, text: source, from } = firstMatch(scope, findQimeiIn)
      if (hit === "") {
        // 没有可换的值时，最想知道的其实是「现在手上是哪一枚」——直接把那行摆出来，
        // 别只说「都是空的」让人回去翻面板。
        const now = qimei36Info()
        const short = `${now.value.slice(0, 6)}…${now.value.slice(-4)}`
        return {
          toast: isZh
            ? (source === ""
              ? `现在用的是 ${short} · ${originLabel(now.source, true)}；剪贴板和输入框里都没有 36 位可换`
              : `${from === "draft" ? "输入框" : "剪贴板"}里没有 36 位指纹（这段 ${source.length} 字）；现在用的是 ${short}`)
            : "No 36-hex device id",
        }
      }
      const value = setQimei36(hit)
      if (value === null) return { toast: isZh ? "那串不像设备指纹" : "Not a device id" }
      // 换完当通道是通的，再真探一次（探不动也别吓人）
      markChannelOk()
      void probeChannel().then(() => syncImport())
      syncImport()
      return {
        toast: isZh ? `指纹换成 ${value.slice(0, 6)}…${value.slice(-4)}` : "Device id updated",
        copy: value,
      }
    })

    ctx.dshGo.panel("fish", {
      view: (scope, caps) => {
        const isZh = !String(caps?.locale ?? "").startsWith("en")
        const account = readAccount()
        const rows = models().map((m) => [
          m.name,
          m.vision ? (isZh ? "看图 + 文字" : "text+image") : (isZh ? "文字" : "text"),
        ])
        const accs = accountRows(isZh)
        const ch = getChannel()
        return {
          type: "stack",
          title: isZh ? "腾讯的鱼" : "Marvis",
          children: [
            {
              type: "callout",
              tone: account === null ? "warn" : ch.state === "bad" ? "warn" : "good",
              text: account === null
                ? (isZh
                  ? "还没登录。先打开「鱼登录」App 用 QQ 登录一次，再回输入框上方点「鱼·导入凭证」。"
                  : "Not signed in. Open the Fish Login app, sign in with QQ, then tap Fish code.")
                : (isZh ? `已登录：${accountLine()}` : `Signed in: ${accountLine()}`),
            },
            { type: "text", text: channelText(isZh), tone: ch.state === "bad" ? "danger" : "muted" },
            { type: "text", text: deviceText(isZh), tone: "muted" },
            { type: "text", text: visionText(isZh), tone: "muted" },
            ...(selfCheckLine === ""
              ? []
              : [{ type: "text", text: selfCheckLine, tone: selfCheckOk === false ? "danger" : "muted" }]),
            {
              type: "metric",
              label: isZh ? "可用 token" : "Available",
              value: { $: "data.avail" },
              caption: { $: "data.caption" },
            },
            ...(accs.length > 1
              ? [
                  { type: "text", text: isZh ? `本地账号（${accs.length}）· 点一行切换` : `Accounts (${accs.length}) · tap to switch`, tone: "muted" },
                  { type: "list", items: accs },
                ]
              : []),
            { type: "text", text: isZh ? "可用模型" : "Models", tone: "muted" },
            { type: "table", columns: [isZh ? "模型" : "Model", isZh ? "输入" : "Input"], rows },
            {
              type: "actions",
              items: [
                { label: isZh ? "刷新额度" : "Refresh", action: "refresh" },
                { label: isZh ? "检查通道" : "Check", action: "probe", style: "plain" },
                { label: isZh ? "上游自检" : "Self-check", action: "selfcheck", style: "plain" },
                { label: isZh ? "剪贴板自检" : "Clipboard", action: "clipcheck", style: "plain" },
                { label: isZh ? "换指纹" : "Device id", action: "fingerprint", style: "plain" },
                { label: isZh ? "退出登录" : "Sign out", action: "signout", style: "plain" },
              ],
            },
          ],
        }
      },
      // 面板打开时拉一次额度；点「刷新额度」用 refresh 再跑一次。
      data: (scope, emit) => {
        let alive = true
        void (async () => {
          const account = await ensureAccount().catch(() => null)
          if (!alive) return
          if (account === null) {
            emit({ avail: "未登录", caption: "" })
            return
          }
          try {
            const w = await fetchWallet(account)
            if (!alive) return
            // 查通了就说明通道是活的（顺带把胶囊收回去）
            markChannelOk()
            emit({
              avail: `${fmt(w.avail)} / ${fmt(w.total)}`,
              caption: w.frozen > 0 ? `冻结 ${fmt(w.frozen)}` : "",
            })
          } catch (error) {
            if (alive) emit({ avail: "查询失败", caption: String(error?.message ?? error).slice(0, 60) })
          }
        })()
        return () => {
          alive = false
        }
      },
      actions: {
        refresh: () => ({ refresh: true }),
        /**
         * 面板上的「换指纹」只能指路 —— 面板读不到剪贴板
         * （`wants: ["clipboard"]` 只对 composer.actions / composer.tools 生效）。
         * 真换的地方是输入框上方那枚「鱼·指纹」胶囊。
         */
        fingerprint: () => ({
          toast: "去输入框上方点「鱼·指纹」：先在「鱼登录」复制一份新凭证，剪贴板里那枚会被收下",
        }),
        // 手动再探一次通道：失效了就把「鱼·导入凭证」放回来
        probe: () => ({
          pending: { label: "查通道", timeoutMs: 20_000 },
          result: async () => {
            const t0 = Date.now()
            const c = await probeChannel()
            const secs = ((Date.now() - t0) / 1000).toFixed(1)
            syncImport()
            // 额度查询本来就是真请求：把耗时也带上，快慢一眼看得出来
            return { toast: `${channelText(true)} · 查了 ${secs}s`.slice(0, 60) }
          },
        }),
        // 真发一句话（就一个 0）过去，等它回字：回字就是通，没回就是不通，
        // 顺便把首字时间量出来——「接通了」这种话不直观，回没回字才直观。
        selfcheck: () => ({
          pending: { label: "自检", timeoutMs: 30_000 },
          result: async () => {
            const { ok, line } = await selfCheck("0")
            selfCheckOk = ok
            selfCheckLine = line
            return { toast: line.slice(0, 80), refresh: true }
          },
        }),
        // 面板这条读不到剪贴板（wants 只管胶囊），所以只报结论、请人去胶囊那边点
        clipcheck: () => ({
          toast: "剪贴板只有输入框上方那枚胶囊读得到：点「鱼·导入凭证」，它会说里面有几千字还是空的",
        }),
        // actions 的签名是 (scope, event)，event.value 才是 action.args 求值结果。
        switch: (_scope, event) => {
          const openid = String(event?.value?.openid ?? "")
          if (openid === "") return { toast: "没认出要切哪个账号" }
          const picked = setActiveAccount(openid)
          if (picked === null) return { toast: "没这个账号（可能刚被删了）" }
          // setActiveAccount 里已经把这个号自己的指纹换上了；这里再确认一次，
          // 顺便把通道重新探一遍——上一个号的 bad 状态不该留给新号。
          let fp = applyAccountFingerprint(picked)
          // 这个号当初没申到（断网、上游抽风）：这次切回来顺手补申一枚，
          // 后台跑、不堵切换，回来再把通道探一遍。
          if (fp === "") {
            void ensureAccountFingerprint(picked)
              .then((minted) => {
                if (minted !== "") void probeChannel().then(() => syncImport())
                syncImport()
              })
              .catch(() => null)
          }
          markChannelOk()
          void probeChannel().then(() => syncImport())
          syncImport()
          // 用刚切过去那条的名字，别读 accountLine()——它里头会判 token 在不在，
          // 号是好的但还没换过 token 的时候会被写成「未登录」。
          const who = picked.nickname || `${picked.openid.slice(0, 6)}…`
          const kind = picked.loginType === "2" ? "微信" : "QQ"
          const fpLine = fp === "" ? "" : ` · 指纹 ${fp.slice(0, 6)}…${fp.slice(-4)}`
          return { toast: `已切到 ${kind}·${who}${fpLine}`, refresh: true }
        },
        signout: () => {
          // signOut 里会顺带把指纹缓存清掉：下一个登录的号要按它自己的来，
          // 不能接着用刚才那个号那枚（同号不同设备 / 换号都会 4100404）。
          signOut()
          markChannelBad("已退出登录")
          syncImport()
          return { toast: "已退出登录（指纹缓存也清了）", refresh: true }
        },
      },
    })

    // 「鱼的记忆」——记的东西归 dsh-fish-memory 那个插件，这里只负责**看得见、改得动**。
    // 手机 App 的设置页是 Flutter 画的，插件那套网页设置页在这儿根本不会出现，
    // 所以入口只能是原生面板：一个页签 + 抽屉里一枚快捷方式 + 设置页一条。
    const memPanel = { key: null, id: null, adding: false }

    ctx.dshGo.panel("memory", {
      view: (scope, caps) => {
        const isZh = !String(caps?.locale ?? "").startsWith("en")
        const t = (zh, en) => (isZh ? zh : en)

        // 第三层之一：新加一条
        if (memPanel.key !== null && memPanel.adding) {
          return {
            v: 2,
            type: "stack",
            title: t("加一条", "New memory"),
            children: [
              { type: "text", text: t("写它该记住的那句话。", "One sentence it should remember."), tone: "muted" },
              {
                type: "form",
                submit: "add",
                submitLabel: t("记下", "Add"),
                children: [
                  { type: "textField", label: t("正文", "Text"), bind: "data.form.text", multiline: true, maxLength: 2000, required: true },
                  {
                    type: "segmented",
                    label: t("分量", "Weight"),
                    bind: "data.form.imp",
                    options: [
                      { label: t("随口提过", "light"), value: "0.5" },
                      { label: t("非常重要", "important"), value: "1" },
                    ],
                  },
                ],
              },
              { type: "actions", items: [{ label: t("取消", "Cancel"), action: "cancel", style: "plain" }] },
            ],
          }
        }

        // 第三层之二：某一条的全文 + 改 + 删
        if (memPanel.key !== null && memPanel.id !== null) {
          const it = entryOf(memPanel.key, memPanel.id)
          if (it !== null) {
            const kind = it.category === "stable_profile" ? t("常驻的", "profile") : t("事儿", "event")
            return {
              v: 2,
              type: "stack",
              title: t("这一条", "One memory"),
              children: [
                { type: "text", text: `${shortTime(it.at)} · ${kind}${it.importance > 0 ? ` · 重要 ${it.importance}` : ""}`, tone: "muted" },
                {
                  type: "form",
                  submit: "save",
                  submitLabel: t("保存", "Save"),
                  children: [
                    { type: "textField", label: t("正文", "Text"), bind: "data.form.text", multiline: true, maxLength: 2000 },
                  ],
                },
                { type: "confirm", id: "del", confirmLabel: t("删掉", "Delete"), cancelLabel: t("算了", "Keep") },
                { type: "actions", items: [{ label: t("返回", "Back"), action: "back", style: "plain" }] },
              ],
            }
          }
        }

        // 第二层：一本库里的条目
        if (memPanel.key !== null) {
          const list = entries(memPanel.key, 40).map((it) => ({
            title: it.text.length > 40 ? `${it.text.slice(0, 40)}…` : it.text || t("（空）", "(empty)"),
            subtitle: `${shortTime(it.at)}${it.category === "stable_profile" ? ` · ${t("常驻", "profile")}` : ""}`,
            trailing: it.importance > 0 ? String(it.importance) : "",
            action: { id: "item", args: { id: it.id } },
          }))
          return {
            type: "stack",
            title: t("鱼的记忆", "Fish memory"),
            children: [
              { type: "text", text: `${memPanel.key} · ${list.length} ${t("条", "rows")}`, tone: "muted" },
              ...(list.length === 0
                ? [{ type: "text", text: t("这本还是空的。", "Nothing here yet."), tone: "muted" }]
                : [{ type: "list", items: list }]),
              {
                type: "actions",
                items: [
                  { label: t("加一条", "New"), action: "new" },
                  { label: t("返回", "Back"), action: "back", style: "plain" },
                ],
              },
            ],
          }
        }

        // 第一层：全部库
        const o = overview()
        const mode = modeOf()
        const rows = o.books.map((b) => ({
          title: b.key.length > 22 ? `${b.key.slice(0, 22)}…` : b.key,
          subtitle: b.lastAt === "" ? t("还没记过", "empty") : shortTime(b.lastAt),
          trailing: `${b.count} ${t("条", "")}`.trim(),
          action: { id: "open", args: { key: b.key } },
        }))
        return {
          type: "stack",
          title: t("鱼的记忆", "Fish memory"),
          children: [
            {
              type: "callout",
              tone: o.total === 0 ? "warn" : "good",
              text: o.total === 0
                ? t("一条都还没有。跟它聊几句，值得记的它自己会记。", "Empty. Chat a bit and it will remember.")
                : t(`记着 ${o.total} 条，其中 ${o.stable} 条是常驻的。`, `${o.total} memories, ${o.stable} profile.`),
            },
            {
              type: "keyValue",
              items: [
                [t("归类", "Grouping"), mode === "workspace" ? t("按工作区（跨会话）", "by workspace") : t("按会话", "per session")],
                [t("库", "Store"), `${o.books.length} ${t("本", "files")}`],
                [t("已删", "Deleted"), String(o.deleted)],
                [t("最近一条", "Latest"), o.lastAt === "" ? "—" : shortTime(o.lastAt)],
              ],
            },
            ...(mode === "workspace"
              ? []
              : [
                  {
                    type: "text",
                    text: t(
                      "现在按会话存：新开一个对话就是一本空库，它不记得刚才聊的。下面那一并会把它们并进本工作区的库，之后所有对话共用——旧库原样留着。",
                      "Memories are per conversation right now, so a new chat starts empty. Merge puts them in one book for this workspace.",
                    ),
                    tone: "muted",
                  },
                  { type: "confirm", id: "join", confirmLabel: t("并成一份", "Merge"), cancelLabel: t("先这样", "Later") },
                ]),
            ...(rows.length === 0
              ? []
              : [{ type: "text", text: t("按会话分，点一行看里面记了什么", "One book per conversation · tap to open"), tone: "muted" },
                 { type: "list", items: rows }]),
            {
              type: "actions",
              items: [
                { label: t("刷新", "Refresh"), action: "refresh" },
                { label: t("备份", "Backup"), action: "backup", style: "plain" },
                { label: t("导出到手机", "Export"), action: "export", style: "plain" },
              ],
            },
            { type: "text", text: STORE_DIR, tone: "muted" },
          ],
        }
      },
      // 表单要的那份数据：选中哪条就把哪条的正文喂进去
      data: (scope, emit) => {
        if (memPanel.key !== null && memPanel.adding) {
          emit({ form: { text: "", imp: "0.5" } })
          return
        }
        if (memPanel.key !== null && memPanel.id !== null) {
          const it = entryOf(memPanel.key, memPanel.id)
          emit({ form: { text: it?.text ?? "" } })
          return
        }
        emit({ form: { text: "" } })
      },
      actions: {
        open: (_scope, event) => {
          memPanel.key = String(event?.value?.key ?? "")
          memPanel.id = null
          memPanel.adding = false
          return { refresh: true }
        },
        item: (_scope, event) => {
          memPanel.id = String(event?.value?.id ?? "")
          memPanel.adding = false
          return { refresh: true }
        },
        // 「加一条」：同一个面板里换成表单，不跳页
        new: () => {
          if (memPanel.key === null) return { toast: "先选一本库" }
          memPanel.id = null
          memPanel.adding = true
          return { refresh: true }
        },
        cancel: () => {
          memPanel.adding = false
          return { refresh: true }
        },
        add: (_scope, event) => {
          if (memPanel.key === null) return { toast: "先选一本库" }
          const values = event?.value?.values ?? {}
          const text = String(values["data.form.text"] ?? "").trim()
          if (text === "") return { toast: "正文空了，没记" }
          const r = addEntry(memPanel.key, text, Number(values["data.form.imp"] ?? 0.5))
          if (!r.ok) return { toast: r.message }
          memPanel.adding = false
          return { toast: "记下了", refresh: true }
        },
        back: () => {
          if (memPanel.adding) memPanel.adding = false
          else if (memPanel.id !== null) memPanel.id = null
          else memPanel.key = null
          return { refresh: true }
        },
        refresh: () => ({ refresh: true }),
        // 改了正文：动之前 memory.js 会先把整本拷一份到 fish-memory-backup
        save: (_scope, event) => {
          if (memPanel.key === null || memPanel.id === null) return { toast: "没选哪一条" }
          const text = String(event?.value?.values?.["data.form.text"] ?? "").trim()
          if (text === "") return { toast: "正文空了，没存" }
          const r = saveText(memPanel.key, memPanel.id, text)
          if (!r.ok) return { toast: r.message }
          return { toast: "改好了", refresh: true }
        },
        del: (_scope, event) => {
          if (event?.value?.confirmed !== true) return { refresh: true }
          if (memPanel.key === null || memPanel.id === null) return { toast: "没选哪一条" }
          const r = remove(memPanel.key, memPanel.id)
          if (!r.ok) return { toast: r.message }
          memPanel.id = null
          return { toast: "删了（收进「已删」，找得回来）", refresh: true }
        },
        backup: () => {
          const r = backupAll()
          return { toast: `${r.books} 本备份好了`, refresh: true }
        },
        // 并进工作区那一本，然后切成「按工作区」：从此新开对话也看得见
        join: (_scope, event) => {
          if (event?.value?.confirmed !== true) return { refresh: true }
          const r = promoteToWorkspace()
          if (!r.ok) return { toast: r.message }
          const one = r.done[0]
          const head = r.done.length > 1 ? `${r.done.length} 个工作区，头一个 ` : ""
          return {
            toast: `${head}${one.file}：并进 ${one.added} 条（重复 ${one.dup}），现共 ${one.total} 条`,
            refresh: true,
          }
        },
        export: () => {
          const r = exportAll()
          return { copy: r.dir, toast: `导出到 ${r.dir}` }
        },
      },
    })
  })
}

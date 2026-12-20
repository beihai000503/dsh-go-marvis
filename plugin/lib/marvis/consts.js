// 腾讯的鱼（Marvis）—— 常量与模型表。
//
// 全部来自对本机客户端流量的实测（抓包比对得出的值，不是猜的）：
//   · 推理  POST https://yybadaccess.3g.qq.com/v1/chat/completions   不要签名头
//   · 业务  POST https://yybadaccess.3g.qq.com/v3/*                  要 md5 签名
//   · 换码  GET  https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth
//   · 续期  POST https://yybadaccess.3g.qq.com/marvis_client_login/marvis_refresh_token
//
// 2026-12-18 对齐 magpie-marvis（facron2004）的新协议：槽位表按它那八个来，
// 旧的 deepseek-v4-pro-external / hy3-preview-agent 那一套上游已经不认了。

export const BASE = "https://yybadaccess.3g.qq.com"
export const BASE_V1 = `${BASE}/v1`
export const BUSINESS_ID = "marvis_client"
export const ACCESS_KEY = "fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi"
export const QQ_APP_ID = "1903794758"
export const WX_APP_ID = "wxb650708317d56f88"
export const REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`
export const REFRESH_PATH = "/marvis_client_login/marvis_refresh_token"
export const WALLET_PATH = "/v3/marvis_get_wallet"
export const PROFILE_PATH = "/marvis_client/marvis_get_user_info"
export const LOGIN_TYPE = { QC: "1", WX: "2" }

/** 模型网关的准入 UA —— 换成别的会被风控拦（4100404），这是端点条件不是伪装。 */
export const CLIENT = "AsyncOpenAI/Python 2.32.0"
/** /v3/* 业务接口的 UA，照抄 Marvis 渲染层。 */
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36"

/**
 * 能用的槽位：[槽位名（填进 model 字段）, 卡片显示名, 上下文, 能力]
 *
 * ⚠ 显示名必须唯一——它是 SLOT_BY_DISPLAY 的键，重名会让映射指错槽位。
 * 2026-12-19 按 magpie-marvis 的静态表对齐（它 0.2.61 实测可用的八个）：
 *   main-auto                   → 服务端自动路由，无固定落点
 *   deepseek-v4.1-flash-external / -official / deepseek-v4-flash-volcengine → 三路 flash
 *   hy4 / hy4-flash             → 混元
 *   HY-Vision-2.0-instruct      → 识图，不吐 reasoning、不调工具
 *   venus-vision-llm            → 上游内部号 server:279790（自报 Qwen3），能识图、能调工具
 */
const TABLE = [
  ["main-auto", "DeepSeek V4.1 Flash（自动）", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["deepseek-v4.1-flash-external", "DeepSeek V4.1 Flash（外援）", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["deepseek-v4.1-flash-official", "DeepSeek V4.1 Flash（官方）", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["deepseek-v4-flash-volcengine", "DeepSeek V4 Flash（火山）", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["hy4", "混元 4", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["hy4-flash", "混元 4 Flash", 1_000_000, { reasoning: true, tools: true, vision: true, efforts: true }],
  ["HY-Vision-2.0-instruct", "混元识图", 32_000, { vision: true, output: 8_000 }],
  ["venus-vision-llm", "Qwen3 识图", 32_000, { vision: true, tools: true }],
]

export const DEFAULT_MODEL = "main-auto"

/** 视觉槽位（专用识图通道；能收图、也能调工具的那两个另算）。 */
export const VISION_SLOT = "HY-Vision-2.0-instruct"

/** 显示名 → 槽位名。 */
export const SLOT_BY_DISPLAY = Object.fromEntries(TABLE.map(([slot, name]) => [name, slot]))
export const DISPLAY_BY_SLOT = Object.fromEntries(TABLE.map(([slot, name]) => [slot, name]))

/**
 * 把「界面给的模型名」收敛成「上游认的槽位名」。
 *
 * 两个方向都要认，但**不能反过来翻译**：
 *   · 收到显示名（自动路由）→ 换成槽位 main-auto
 *   · 收到槽位名（main-auto）→ 原样返回
 *   · 都不是 → 原样返回，让上游自己回「无效模型id」
 */
export function canonicalModelId(model) {
  const id = String(model ?? "")
  if (SLOT_BY_DISPLAY[id] !== undefined) return SLOT_BY_DISPLAY[id]
  if (DISPLAY_BY_SLOT[id] !== undefined) return id
  return id
}

export function models() {
  return TABLE.map(([slot, name, context, cap]) => ({
    slot,
    name,
    contextWindow: context,
    maxOutput: cap.output ?? 32_000,
    vision: cap.vision === true,
    reasoning: cap.reasoning === true,
  }))
}

/**
 * 新对话默认走腾讯的鱼。
 *
 * 为什么不改 YAML：profile 的 `cordis.patch.yml` 是用户的地盘，格式还带
 * `!!js` 标签，自己拼字符串迟早拼坏。App 里本来就有个服务管这件事——
 * `ctx.agentDefaultModel`（服务名就是 agentDefaultModel），
 * `saveSelection({provider, model, reasoningEffort})` 走的是跟设置页
 * 一模一样的写入路径（configEditor + profile 锁），所以用它。
 *
 * 三个注意：
 *  1. `model` 要填**卡片上那个显示名**（`deepseek-v4-1-flash-261017`），
 *     不是发给上游的槽位名（`main-auto`）——GUI 认的是 listModels 报的 id。
 *  2. 只在首次数好一次，落个标记。用户后来自己换模型，我们不去抢回来。
 *  3. `saveSelection` 在 `rememberLastSelection === false` 时直接跳过，
 *     那是用户显式要求"固定默认"，我们尊重它，不重试。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { getChannel } from "./marvis/channel.js"

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
const MARK_FILE = path.join(DSH_HOME, "marvis-mobile", "default-model.json")

/** 跟插件 provider 注册的路由名一致。 */
export const DEFAULT_PROVIDER = "marvis"
/** 显示名，不是槽位名（GUI 认 listModels 报的 id）。2026-12-19 起槽位表换成 magpie 那八个。 */
export const DEFAULT_MODEL = "DeepSeek V4.1 Flash（自动）"
/**
 * 首次设默认时的思考深度。
 *
 * 只在**用户还没自己选过**的情况下用。`high` 在鱼这边很慢（頲实测：高要等很久
 * 才回话），所以默认给 `medium`（界面上是「中」）；用户自己调过就一律不动，
 * 见下面 `applyDefaultModel` 里的 `reasoningEffort` 处理。
 */
export const DEFAULT_EFFORT = "medium"
/** 三档：none/medium/max，跟 provider.js 的 EFFORT_MENU 一致（旧六档由 EFFORT_ALIAS 收进来）。 */
export const EFFORTS = ["none", "medium", "max"]

export function readMark() {
  try {
    const raw = JSON.parse(fs.readFileSync(MARK_FILE, "utf8"))
    if (raw && typeof raw === "object") return raw
  } catch {
    /* 没标记或坏了都当没做过 */
  }
  return null
}

function writeMark(next) {
  try {
    fs.mkdirSync(path.dirname(MARK_FILE), { recursive: true })
    fs.writeFileSync(MARK_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  } catch {
    /* 写不了标记不影响功能，最多下次再试一遍 */
  }
}

/** 该不该动：通道好用、还没设过。 */
export function shouldApply() {
  if (readMark()?.done === true) return false
  return getChannel().state === "ok"
}

/**
 * 把默认模型指到鱼。
 *
 * @param ctx 拥有 `agentDefaultModel` 服务的上下文（要在 `ctx.inject(["agentDefaultModel"], ...)` 里传给那个 child ctx）
 * @param options.force 忽略标记强制写一次（测试与「恢复默认」用）
 * @returns `{status, ...}`，`status` 取值：
 *   `skipped:marked` / `skipped:channel` / `unavailable` / `unchanged` / `saved` / `skipped:<reason>`
 */
export async function applyDefaultModel(ctx, options = {}) {
  if (!options.force && readMark()?.done === true) return { status: "skipped:marked" }
  if (!options.force && getChannel().state !== "ok") return { status: "skipped:channel" }

  const service = ctx?.agentDefaultModel
  if (service === undefined || typeof service.saveSelection !== "function") {
    return { status: "unavailable" }
  }

  // 读一次现状：已经指到鱼、且档位就是中档，就只补标记。
  let now = null
  try {
    now = service.currentSelection() ?? null
  } catch {
    /* 读不出来就按"没设过"处理 */
  }
  if (now?.provider === DEFAULT_PROVIDER && now?.model === DEFAULT_MODEL && now?.reasoningEffort === DEFAULT_EFFORT) {
    writeMark({ done: true, at: Date.now(), provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL, via: "already" })
    return { status: "unchanged", selection: now }
  }

  // 首次设：模型指到鱼，档位固定中档（頲 2026-11-14 定：高太慢，别默认高）。
  // 之后用户自己在选择器里改成别的档位，我们不再插手——标记已经落下了。
  const selection = {
    provider: DEFAULT_PROVIDER,
    model: DEFAULT_MODEL,
    reasoningEffort: options.effort ?? DEFAULT_EFFORT,
  }

  try {
    const receipt = await service.saveSelection(selection)
    if (receipt?.status === "saved") {
      writeMark({
        done: true,
        at: Date.now(),
        provider: DEFAULT_PROVIDER,
        model: DEFAULT_MODEL,
        effort: selection.reasoningEffort,
      })
      return { status: "saved", selection, receipt }
    }
    // 用户把默认锁成固定了（rememberLastSelection=false），别硬抢
    return { status: `skipped:${receipt?.code ?? "unknown"}`, receipt }
  } catch (error) {
    return { status: "error", message: `${error?.message ?? error}` }
  }
}

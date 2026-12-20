// 通道健康度：决定「鱼·导入凭证」这枚胶囊到底要不要露出来。
//
// 要的行为是：登录成功、模型通道能用 → 把这枚胶囊收起；通道失效（凭证过期、
// 被踢、额度耗尽）→ 再把它露回来。所以这里**只在能确定的时候下结论**：
//
//   没账号          → need-login  露出（要人去登）
//   钱包查得通       → ok          收起
//   401/403/-107/-101 → bad         露出
//   超时/断网/其它   → unknown     保持现状（别因为一次断网就弹回来）
//
// 状态落盘，重启后不用再探一遍；但插件启动时照样会异步探一次，因为通道可能
// 在这段时间里被别的设备踢掉。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ensureAccount, fetchWallet } from "./auth.js"

// 跟 auth.js 用同一个家目录规则（那边是私有的，这里照抄一遍，免得为了一个常量改导出面）
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
const DIR = path.join(DSH_HOME, "marvis-mobile")
const FILE = path.join(DIR, "channel.json")

/**
 * 判定为「凭证不可用」的那些说法。命中就一定要把胶囊露回来。
 *
 * ⚠ 只认 401 / 4100403。403 是网关风控的拒绝（4100406「非法请求」），凭证好着呢——
 *   把它算成登录过期，会让人白跑一趟重新登录，而且下次再撞上还是同样的结果。
 */
const AUTH_HINT =
  /HTTP\s*401|\bcode=4100403\b|\bcode=(-107|-101)\b|RC_NO_AUTH|登录态过期|未登录|INVALID_CREDENTIAL|MISSING_CREDENTIAL/i

let memo = null
const listeners = new Set()

function readState() {
  if (memo !== null) return memo
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"))
    memo = {
      state: typeof j?.state === "string" ? j.state : "unknown",
      reason: typeof j?.reason === "string" ? j.reason : "",
      at: Number(j?.at ?? 0) || 0,
    }
  } catch {
    memo = { state: "unknown", reason: "", at: 0 }
  }
  return memo
}

function writeState(next) {
  const prev = readState()
  memo = { ...next, at: Date.now() }
  // 状态没变就别惊动监听者，也别写盘（省一次无谓的清单重写）
  const changed = prev.state !== memo.state
  try {
    fs.mkdirSync(DIR, { recursive: true })
    const tmp = `${FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(memo), "utf8")
    fs.renameSync(tmp, FILE)
  } catch {
    /* 落盘失败不影响本次运行 */
  }
  if (changed) {
    for (const fn of listeners) {
      try {
        fn(memo)
      } catch {
        /* 监听者自己的锅 */
      }
    }
  }
  return memo
}

/** 当前判定。`state` ∈ need-login | ok | bad | unknown。 */
export function getChannel() {
  return readState()
}

/** 通道能用（一次成功的对话 / 钱包查通了）。 */
export function markChannelOk() {
  return writeState({ state: "ok", reason: "" })
}

/** 通道确定不可用。只有凭证类失败才该走这里。 */
export function markChannelBad(reason) {
  return writeState({ state: "bad", reason: String(reason ?? "").slice(0, 120) })
}

export function onChannelChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/**
 * 真查一次。返回最新判定。
 *
 * 不抛错——通道探测失败不该把插件拖垮，最坏就是维持原判。
 */
export async function probeChannel() {
  const account = await ensureAccount().catch(() => null)
  if (account === null) return writeState({ state: "need-login", reason: "" })
  try {
    await fetchWallet(account)
    return markChannelOk()
  } catch (error) {
    const text = String(error?.message ?? error)
    if (AUTH_HINT.test(text)) return markChannelBad(text)
    return readState()
  }
}

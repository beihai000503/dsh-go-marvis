// 登录态：换码、续期、钱包、用户信息，以及落盘。
//
// 落盘位置：$DSH_HOME/marvis-mobile/auth.json
//   { "accounts": { "<openid>": { openid, accessToken, refreshToken, guid, loginType,
//                                 expiresAt, nickname, avatar } }, "active": "<openid>" }
// 只在本机，不上传。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  BASE,
  BROWSER_UA,
  LOGIN_TYPE,
  PROFILE_PATH,
  REDIRECT,
  REFRESH_PATH,
  WALLET_PATH,
} from "./consts.js"
import { businessHeaders, ualSignature } from "./protocol.js"
import {
  fingerprintOwner,
  markFingerprintOwner,
  mintQimeiFor,
  qimei36,
  resetQimei,
  useQimeiOf,
} from "./fingerprint.js"

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
const AUTH_DIR = path.join(DSH_HOME, "marvis-mobile")
const AUTH_FILE = path.join(AUTH_DIR, "auth.json")

/** 官方换取端点反查出来的浏览器 UA（服务端按它识别调用方）。 */
const MARVIS_UA = BROWSER_UA

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60_000
const WX_TTL_MS = 2 * 60 * 60_000

function emptyState() {
  return { accounts: {}, active: "" }
}

export function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"))
    if (raw === null || typeof raw !== "object") return emptyState()
    const accounts = raw.accounts !== null && typeof raw.accounts === "object" ? raw.accounts : {}
    return { accounts, active: String(raw.active ?? "") }
  } catch {
    return emptyState()
  }
}

export function writeState(state) {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  const tmp = `${AUTH_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8")
  fs.renameSync(tmp, AUTH_FILE)
}

/** 当前活动账号（没登录返回 null）。 */
export function readAccount() {
  const state = readState()
  const list = Object.values(state.accounts)
  if (list.length === 0) return null
  const picked = state.active !== "" ? state.accounts[state.active] : list[0]
  if (picked === undefined || picked === null) return list[0]
  if (!picked.accessToken || !picked.openid) return null
  return picked
}

export function saveAccount(account) {
  const state = readState()
  const merged = { ...state.accounts[account.openid], ...account }
  // 每个号自带一枚「当时用的」指纹：切号时跟着换，别让新号拿上一个号那枚出门。
  //
  // 但只接「确实属于这个号」的那枚：盘上这枚若是别的号申的（或者压根不知道
  // 谁申的，比如编包机器那枚），就不记到它名下——留空，让导入时的
  // ensureAccountFingerprint 知道它还缺一枚，去现申请。
  if (!/^[0-9a-f]{36}$/i.test(String(merged.qimei36 ?? ""))) {
    try {
      const owner = fingerprintOwner()
      if (owner !== "" && owner === String(account.openid ?? "")) {
        merged.qimei36 = qimei36()
      } else {
        delete merged.qimei36
      }
    } catch {
      delete merged.qimei36
    }
  }
  state.accounts[account.openid] = merged
  state.active = account.openid
  writeState(state)
  return merged
}

/** 本地存着的所有账号（不带 token，只够画列表用）。 */
export function listAccounts() {
  const state = readState()
  return Object.values(state.accounts)
    .filter((a) => a !== null && typeof a === "object")
    .map((a) => ({
      openid: String(a.openid ?? ""),
      nickname: String(a.nickname ?? ""),
      avatar: String(a.avatar ?? ""),
      loginType: String(a.loginType ?? "1"),
      expiresAt: Number(a.expiresAt ?? 0),
      active: String(a.openid ?? "") === state.active,
    }))
}

/** 切当前账号。账号不存在返回 null（不写盘）。 */
export function setActiveAccount(openid) {
  const id = String(openid ?? "")
  const state = readState()
  if (id === "" || state.accounts[id] === undefined) return null
  state.active = id
  writeState(state)
  // 指纹跟着号走：这个号记着自己的那枚就换上，没记就退回盘上兜底。
  applyAccountFingerprint(state.accounts[id])
  return state.accounts[id]
}

/**
 * 把「这个号的指纹」装到当前进程里。
 *
 * 少了这一步，切完号第一轮还是拿上一个号那枚出门，上游直接 4100404 ——
 * 2027-01-02 手机上撞的就是这个。号上没存过指纹，就把缓存丢掉走盘上兜底。
 */
export function applyAccountFingerprint(account) {
  const own = String(account?.qimei36 ?? "").trim().toLowerCase()
  if (/^[0-9a-f]{36}$/.test(own) && useQimeiOf(own) !== null) {
    markFingerprintOwner(String(account?.openid ?? ""))
    return own
  }
  resetQimei()
  return ""
}

/**
 * 给一个号弄一枚真指纹：它自己带就用它的，没带就现向上游申请。
 *
 * 申请是在 openid 上派生 MAC 去 snowflake 换，换回来的就是「Beacon 真发过」那种；
 * 换不到（断网、上游变了）返回空串，调用方照常走盘上兜底，不至于卡住登录。
 *
 * @param {{ openid?: string, qimei36?: string }} account
 * @returns {Promise<string>}
 */
export async function ensureAccountFingerprint(account) {
  const own = String(account?.qimei36 ?? "").trim().toLowerCase()
  if (/^[0-9a-f]{36}$/.test(own) && useQimeiOf(own) !== null) return own
  const openid = String(account?.openid ?? "").trim()
  if (openid === "") return ""
  const minted = await mintQimeiFor(openid).catch(() => "")
  if (minted === "") {
    resetQimei()
    return ""
  }
  // 记到这个号名下，下次切回来直接用，不再申请
  saveAccount({ ...account, qimei36: minted })
  return minted
}

/** 删掉指定账号（不影响别的账号）；删的是当前账号就顺位到剩下第一个。 */
export function removeAccount(openid) {
  const id = String(openid ?? "")
  const state = readState()
  if (id === "") {
    // 没指定就删当前那个（兼容老调用）
    if (state.active === "") return false
    delete state.accounts[state.active]
  } else {
    if (state.accounts[id] === undefined) return false
    delete state.accounts[id]
  }
  const rest = Object.keys(state.accounts)
  if (state.active !== "" && state.accounts[state.active] === undefined) {
    state.active = rest.length > 0 ? rest[0] : ""
  }
  writeState(state)
  return true
}

export function signOut() {
  const done = removeAccount("")
  // 号没了，指纹缓存也别留着——下一个登录的号要按它自己的来
  resetQimei()
  return done
}

/** `Set-Cookie` 拆成 map。不能用 get("set-cookie") 再 split(",")——Expires 里有逗号。 */
export function parseSetCookies(headers) {
  const lines =
    typeof headers?.getSetCookie === "function"
      ? headers.getSetCookie()
      : String(headers?.get?.("set-cookie") ?? "")
          .split(/,(?=\s*[^;=]+=)/)
          .filter(Boolean)
  const jar = new Map()
  for (const line of lines) {
    const pair = String(line).split(";")[0]
    const i = pair.indexOf("=")
    if (i <= 0) continue
    const name = pair.slice(0, i).trim()
    const value = pair.slice(i + 1).trim()
    if (!name || jar.has(name)) continue
    jar.set(name, value)
  }
  return jar
}

function expiresAtOf(info, { loginType, now = Date.now() } = {}) {
  const raw = info?.access_token_expire_time
  if (raw !== undefined && raw !== null && String(raw) !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n
  }
  const rel = Number(info?.expires_in ?? NaN)
  if (Number.isFinite(rel) && rel > 0) return now + rel * 1000
  return now + (isWx(loginType) ? WX_TTL_MS : DEFAULT_TTL_MS)
}

function isWx(loginType) {
  return String(loginType ?? "") === "2" || /^WX/i.test(String(loginType ?? ""))
}

function loginTypeCode(raw) {
  const s = String(raw ?? "")
  if (s === "2") return "2"
  return /^WX/i.test(s) ? "2" : "1"
}

function normalize(info, accessToken, openid, extra = {}) {
  const loginType = loginTypeCode(info?.login_type ?? extra.loginType)
  return {
    openid,
    accessToken,
    refreshToken: extra.refreshToken ?? "",
    guid: String(extra.guid ?? ""),
    loginType,
    expiresAt: expiresAtOf(info, { loginType }),
    nickname: String(info?.nick_name ?? info?.nickname ?? ""),
    avatar: String(info?.head_img_url ?? info?.avatar ?? ""),
  }
}

function accountFromCookies(jar, opts = {}) {
  const openid = jar.get("openid")
  const accessToken = jar.get("accesstoken") ?? jar.get("access_token")
  if (!openid || !accessToken) return null
  return normalize(
    {
      access_token: accessToken,
      openid,
      nick_name: jar.get("nickname") || undefined,
      head_img_url: jar.get("head_img_url") || undefined,
      access_token_expire_time: jar.get("access_token_expire_time") || undefined,
      login_type: jar.get("logintype") || opts.loginType || "",
    },
    accessToken,
    openid,
    { guid: opts.guid, refreshToken: jar.get("refreshtoken") || "" },
  )
}

function loginError(errCode, msg) {
  const code = Number(errCode)
  const hint =
    code === -109
      ? "（-109 RC_PARAMS_INVALID：参数检查未通过 —— 最常见是缺设备 guid，也可能缺 login_type / code。参数检查在 code 校验之前，不能据此说 code 过期）"
      : code === -107
        ? "（-107：参数已通过、认证校验失败 —— code 无效、已过期或已被消费，重新登录一次；与账号本身无关）"
        : ""
  return new Error(`登录失败（code=${errCode}）：${msg}${hint}`)
}

/**
 * 用授权码换登录态。成功形态是 **302 + Set-Cookie**（不是 JSON），
 * 所以必须 redirect:"manual"——跟着跳就把登录态丢了。
 * guid 必须与发起授权时同一个；不带一定 -109，带了但不是这次的 -107。
 */
export async function exchangeCode(code, loginType, guid, state) {
  if (!code) throw new Error("换取登录态失败：没有授权码。重新走一遍登录。")
  if (!guid) throw new Error("换取登录态失败：缺少设备 guid（Ual-Access-Guid 必填，不带一律 -109）。")

  const params = { login_type: loginType, code }
  if (state !== undefined && state !== null && String(state) !== "") params.state = String(state)
  const query = new URLSearchParams(params).toString()
  const url = `${REDIRECT}?${query}`

  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "User-Agent": MARVIS_UA,
      "Ual-Access-Guid": String(guid),
    },
    signal: AbortSignal.timeout(30_000),
  })

  const fromCookie = accountFromCookies(parseSetCookies(res.headers), { loginType, guid })
  if (fromCookie !== null) return saveAccount(fromCookie)

  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location") ?? ""
    throw new Error(
      `登录失败：服务端返回 ${res.status}，但没有下发登录 Cookie（Location=${to || "空"}）。重新走一遍登录。`,
    )
  }

  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`登录接口返回的既不是 302 + Cookie 也不是 JSON（HTTP ${res.status}）：${text.slice(0, 200) || "空响应"}`)
  }

  const info = body?.user_info ?? body?.data ?? body ?? null
  const accessToken = info?.access_token ?? info?.accessToken ?? body?.access_token
  const openid = info?.openid ?? info?.openId ?? info?.open_id
  const biz = Number(body?.code ?? 0)
  if (accessToken && openid && (biz === 0 || Number.isNaN(biz))) {
    return saveAccount(normalize(info, accessToken, openid, { guid, loginType }))
  }
  throw loginError(biz || res.status, body?.msg ?? "未返回 access_token / openid")
}

/**
 * 续期。正确端点是 POST /marvis_client_login/marvis_refresh_token，
 * 不是 GET /v3/marvis_refresh_token（那个恒定 -109）。
 * refresh_token 一次性，必须串行——这里用一条队列钉住。
 */
let refreshChain = Promise.resolve()

export function refreshAccount(account) {
  const run = refreshChain.then(async () => {
    const body = JSON.stringify({
      userInfo: {
        openId: account.openid,
        refreshToken: account.refreshToken,
        accessToken: account.accessToken,
        loginType: "Marvis",
      },
    })
    const res = await fetch(`${BASE}${REFRESH_PATH}`, {
      method: "POST",
      headers: businessHeaders(account, { query: body, method: "POST" }),
      body,
      signal: AbortSignal.timeout(30_000),
    })
    const json = await res.json().catch(() => null)
    if (json === null || Number(json?.code ?? -1) !== 0) {
      throw new Error(`续期失败（code=${json?.code ?? res.status}）：${json?.msg ?? "无响应"}`)
    }
    const info = json?.user_info ?? {}
    const next = {
      ...account,
      accessToken: String(info.access_token ?? account.accessToken),
      refreshToken: String(info.refresh_token ?? "") || account.refreshToken,
      expiresAt: expiresAtOf(info, { loginType: account.loginType }),
    }
    return saveAccount(next)
  })
  refreshChain = run.catch(() => undefined)
  return run
}

/** 拿到一个「还有效」的账号；快过期就先续一次。 */
export async function ensureAccount() {
  const account = readAccount()
  if (account === null) return null
  const lead = 5 * 60_000
  if (Number(account.expiresAt ?? 0) - Date.now() > lead) return account
  try {
    return await refreshAccount(account)
  } catch {
    return account
  }
}

/** 钱包（额度）。 */
export async function fetchWallet(account) {
  const body = "{}"
  const res = await fetch(`${BASE}${WALLET_PATH}`, {
    method: "POST",
    headers: businessHeaders(account, { query: body, method: "POST" }),
    body,
    signal: AbortSignal.timeout(15_000),
  })
  const json = await res.json().catch(() => null)
  if (json === null || Number(json?.code ?? -1) !== 0) {
    throw new Error(`查额度失败（HTTP ${res.status}）：${json?.msg ?? "无响应"}`)
  }
  const d = json.data ?? {}
  return {
    total: Number(d.total_tokens ?? 0),
    used: Number(d.used_tokens ?? 0),
    avail: Number(d.avail_tokens ?? 0),
    frozen: Number(d.frozen_tokens ?? 0),
  }
}

/** 昵称 / 头像。签名 POST，且**不能**带 Ual-Access-Access-Token（带了 500）。 */
export async function fetchProfile(account) {
  const body = JSON.stringify({
    userInfo: {
      openId: account.openid,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      loginType: account.loginType === "2" ? "WX" : "QC",
      guid: account.guid,
    },
  })
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  const res = await fetch(`${BASE}${PROFILE_PATH}`, {
    method: "POST",
    headers: {
      Accept: "*/*",
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": BROWSER_UA,
      "Ual-Access-Businessid": "marvis_client",
      "Ual-Access-Timestamp": timestamp,
      "Ual-Access-Nonce": nonce,
      "Ual-Access-Signature": ualSignature(body, timestamp, nonce),
      "Ual-Access-Guid": account.guid ?? "",
    },
    body,
    signal: AbortSignal.timeout(15_000),
  })
  const json = await res.json().catch(() => null)
  if (json === null || Number(json?.ret ?? -1) !== 0) return null
  if (!json.nick_name && !json.head_img_url) return null
  const next = {
    ...account,
    nickname: String(json.nick_name ?? account.nickname ?? ""),
    avatar: String(json.head_img_url ?? account.avatar ?? ""),
  }
  return saveAccount(next)
}

export { LOGIN_TYPE }

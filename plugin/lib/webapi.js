// Web 后台的只读/操作接口：挂在宿主 webServer 上，只收本机请求。
//
// 给 client.js 那个后台页面用。剪贴板那条链接不了网页版（网页里没有 dshGo 桥），
// 所以这里补一个「表单导入」入口——把 code / guid 粘进来就行。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { BASE, models } from "./marvis/consts.js"
import {
  applyAccountFingerprint,
  exchangeCode,
  fetchProfile,
  fetchWallet,
  listAccounts,
  readAccount,
  refreshAccount,
  removeAccount,
  readState,
  setActiveAccount,
  signOut,
} from "./marvis/auth.js"

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
const AUTH_FILE = path.join(DSH_HOME, "marvis-mobile", "auth.json")

/** 只保本机：远端地址一律拒。宿主起在 127.0.0.1 时 Host 也是回环。 */
function isLocal(req) {
  const remote = String(req?.socket?.remoteAddress ?? "")
  const host = String(req?.headers?.host ?? "").toLowerCase()
  const remoteOk = remote === "" || remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1"
  const hostOk = host === "" || /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
  return remoteOk && hostOk
}

function sendJson(res, body, code = 200) {
  try {
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    })
    res.end(JSON.stringify(body))
  } catch {
    try {
      res.end("{}")
    } catch {
      /* 连接已断 */
    }
  }
}

async function readBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > 256 * 1024) throw new Error("body 太大")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function mask(openid) {
  const s = String(openid ?? "")
  if (s.length <= 8) return s === "" ? "" : "***"
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

/** 登录态 + 额度 + 模型目录，一次给全，前端只打一趟。 */
async function summary() {
  const account = readAccount()
  const state = readState()
  const modelRows = models().map((m) => ({
    slot: m.slot,
    name: m.name,
    contextWindow: m.contextWindow,
    maxOutput: m.maxOutput,
    vision: m.vision === true,
    reasoning: m.reasoning === true,
  }))

  let wallet = null
  let walletError = ""
  let profileError = ""
  if (account !== null) {
    try {
      const w = await fetchWallet(account)
      wallet = w
    } catch (error) {
      walletError = String(error?.message ?? error)
    }
    try {
      await fetchProfile(account)
    } catch (error) {
      profileError = String(error?.message ?? error)
    }
  }

  // 重新读一次：fetchProfile 可能把昵称写回去了。
  const fresh = readAccount() ?? account
  const expiresAt = Number(fresh?.expiresAt ?? 0)
  return {
    ok: true,
    authFile: AUTH_FILE,
    authFileExists: fs.existsSync(AUTH_FILE),
    accountCount: Object.keys(state.accounts ?? {}).length,
    accounts: listAccounts().map((a) => ({
      openidMasked: mask(a.openid),
      openid: a.openid,
      nickname: a.nickname,
      avatar: a.avatar,
      loginTypeName: a.loginType === "2" ? "微信" : "QQ",
      loginType: a.loginType,
      expiresAt: a.expiresAt,
      expiresInMinutes: a.expiresAt > 0 ? Math.round((a.expiresAt - Date.now()) / 60_000) : null,
      active: a.active,
    })),
    account:
      fresh === null
        ? null
        : {
            nickname: String(fresh.nickname ?? ""),
            loginType: String(fresh.loginType ?? ""),
            loginTypeName: String(fresh.loginType ?? "") === "2" ? "微信" : "QQ",
            openidMasked: mask(fresh.openid),
            guidMasked: mask(fresh.guid),
            expiresAt,
            expiresInMinutes: expiresAt > 0 ? Math.round((expiresAt - Date.now()) / 60_000) : null,
            hasRefreshToken: String(fresh.refreshToken ?? "") !== "",
            avatar: String(fresh.avatar ?? ""),
          },
    wallet,
    walletError,
    profileError,
    models: modelRows,
    base: BASE,
  }
}

export function installWebApi(ctx) {
  if (typeof ctx.inject !== "function") return

  ctx.inject(["webServer"], (webCtx) => {
    const server = webCtx?.webServer
    if (server === undefined || server === null || typeof server.register !== "function") return

    const guard = (handler) => async (req, res) => {
      if (!isLocal(req)) return sendJson(res, { ok: false, reason: "local only" }, 403)
      try {
        return await handler(req, res)
      } catch (error) {
        return sendJson(res, { ok: false, reason: String(error?.message ?? error) }, 500)
      }
    }

    ctx.effect(
      () =>
        server.register({
          kind: "exact",
          path: "/local-marvis/api/summary",
          handler: guard(async (req, res) => {
            if (String(req?.method ?? "GET").toUpperCase() !== "GET") {
              return sendJson(res, { ok: false, reason: "use GET" }, 405)
            }
            return sendJson(res, await summary())
          }),
        }),
      "local-marvis.summary-route",
    )

    ctx.effect(
      () =>
        server.register({
          kind: "exact",
          path: "/local-marvis/api/refresh",
          handler: guard(async (req, res) => {
            if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
              return sendJson(res, { ok: false, reason: "use POST" }, 405)
            }
            const account = readAccount()
            if (account === null) return sendJson(res, { ok: false, reason: "还没登录" })
            const next = await refreshAccount(account)
            return sendJson(res, {
              ok: true,
              expiresAt: Number(next?.expiresAt ?? 0),
              expiresInMinutes: Math.round((Number(next?.expiresAt ?? 0) - Date.now()) / 60_000),
            })
          }),
        }),
      "local-marvis.refresh-route",
    )

    ctx.effect(
      () =>
        server.register({
          kind: "exact",
          path: "/local-marvis/api/signout",
          handler: guard(async (req, res) => {
            if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
              return sendJson(res, { ok: false, reason: "use POST" }, 405)
            }
            const raw = await readBody(req)
            let body = null
            try {
              body = JSON.parse(raw || "{}")
            } catch {
              body = null
            }
            const openid = String(body?.openid ?? "").trim()
            if (openid !== "") {
              if (!removeAccount(openid)) return sendJson(res, { ok: false, reason: "没有这个账号" })
              return sendJson(res, { ok: true, account: await summary() })
            }
            signOut()
            return sendJson(res, { ok: true, account: await summary() })
          }),
        }),
      "local-marvis.signout-route",
    )

    // 切当前账号：切过去如果快过期就先续一次，免得聊天时报 4100403。
    ctx.effect(
      () =>
        server.register({
          kind: "exact",
          path: "/local-marvis/api/switch",
          handler: guard(async (req, res) => {
            if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
              return sendJson(res, { ok: false, reason: "use POST" }, 405)
            }
            const raw = await readBody(req)
            let body = null
            try {
              body = JSON.parse(raw || "{}")
            } catch {
              return sendJson(res, { ok: false, reason: "body 不是 JSON" })
            }
            const openid = String(body?.openid ?? "").trim()
            const picked = setActiveAccount(openid)
            if (picked === null) return sendJson(res, { ok: false, reason: "没有这个账号" })
            // setActiveAccount 里已经把指纹换成这个号自己的了，这里把结果报给界面
            const fingerprint = applyAccountFingerprint(picked)
            let renewError = ""
            if (Number(picked.expiresAt ?? 0) - Date.now() < 5 * 60_000) {
              try {
                await refreshAccount(picked)
              } catch (error) {
                renewError = String(error?.message ?? error)
              }
            }
            return sendJson(res, { ok: true, renewError, fingerprint, account: await summary() })
          }),
        }),
      "local-marvis.switch-route",
    )

    ctx.effect(
      () =>
        server.register({
          kind: "exact",
          path: "/local-marvis/api/import",
          handler: guard(async (req, res) => {
            if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
              return sendJson(res, { ok: false, reason: "use POST" }, 405)
            }
            const raw = await readBody(req)
            let body = null
            try {
              body = JSON.parse(raw || "{}")
            } catch {
              return sendJson(res, { ok: false, reason: "body 不是 JSON" })
            }
            const code = String(body?.code ?? "").trim()
            const guid = String(body?.guid ?? "").trim()
            if (code === "") return sendJson(res, { ok: false, reason: "缺 code" })
            if (!/^[0-9a-fA-F]{32}$/.test(guid)) {
              return sendJson(res, { ok: false, reason: "guid 得是 32 位十六进制（没有 guid 一定 -109）" })
            }
            const loginType = String(body?.loginType ?? "QC").toUpperCase().startsWith("W") ? "WX" : "QC"
            const account = await exchangeCode(code, loginType, guid.toLowerCase(), String(body?.state ?? ""))
            await fetchProfile(account).catch(() => null)
            return sendJson(res, { ok: true, account: await summary() })
          }),
        }),
      "local-marvis.import-route",
    )
  })
}

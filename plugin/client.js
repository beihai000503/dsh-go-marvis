/**
 * local-marvis 的 Web 后台（浏览器半侧）。
 *
 * 挂在网页版侧栏的「腾讯的鱼」入口：注册 sidebar.panellist 一枚图标 + main 一块整页。
 * dsh-Go 那边会把它当「网页插件面板」显示（全部功能 › 插件 / 对话详情 › 插件）。
 *
 * 事实来源只有 /local-marvis/api/*，页面自己不碰任何凭据文件。
 */

window.__ModuleLoader__.load({
  id: "local-marvis",
  factory(require) {
    const React = require("react")
    const h = React.createElement

    const API = "/local-marvis/api"
    const NS = "local-marvis"
    const LANG_KEY = "local-marvis.lang.v1"

    const DICTS = {
      zh: {
        panel: "腾讯的鱼",
        title: "腾讯的鱼",
        subtitle: "Marvis 凭证 / 额度 / 模型，一处看全",
        account: "登录态",
        notLoggedIn: "还没登录",
        loginTip: "在手机上用「鱼登录」App 走一遍 QQ 或微信，回来点输入框上方的「鱼·导入凭证」；或者用下面的表单手工粘。",
        nickname: "昵称",
        kind: "方式",
        openid: "openid",
        guid: "设备 guid",
        expires: "有效期",
        refreshToken: "refresh_token",
        yes: "有",
        no: "无",
        minutes: "分钟",
        expired: "已过期",
        wallet: "额度",
        total: "总额",
        used: "已用",
        avail: "可用",
        frozen: "冻结中",
        walletFail: "额度查不到",
        models: "模型",
        colSlot: "槽位",
        colName: "上游模型",
        colCtx: "上下文",
        colOut: "输出",
        colCap: "能力",
        vision: "看图",
        reasoning: "思考",
        textOnly: "文字",
        refresh: "刷新",
        renew: "续期",
        signout: "退出登录",
        importTitle: "手工导入凭据",
        importTip: "从「鱼登录」里复制那段 JSON，或者只填 code 和 guid。guid 缺了服务端一律 -109。",
        code: "code",
        importBtn: "换登录态",
        importing: "正在换…",
        working: "处理中…",
        done: "好了",
        fail: "失败",
        accountFile: "落盘位置",
        base: "网关",
        accountCount: "本地账号数",
        ok: "状态",
        signoutConfirm: "真要退出？本地这一份会被删掉，得重新登一次。",
        apiHint: "这个页面的数据来自本机接口，只有 127.0.0.1 能访问。",
        loading: "读着呢…",
        langBtn: "EN",
        accounts: "本地账号",
        accountsTip: "换账号只改这里选中的那个，聊天和面板都跟着走。",
        switchTo: "切到这个",
        removeOne: "删掉",
        usingNow: "当前",
        removeConfirm: "删掉这个账号的本地凭据？别的不动。",
        addHint: "想登第二个号：打开「鱼登录」换号登一次，回来点「鱼·导入凭证」——会多出一行，不覆盖旧的。",
        emptyAccounts: "一个都没有",
      },
      en: {
        panel: "Marvis",
        title: "Marvis",
        subtitle: "Credentials, quota and models in one place",
        account: "Account",
        notLoggedIn: "Not signed in",
        loginTip: "Run the Fish Login app on your phone, then tap Fish code above the input; or paste into the form below.",
        nickname: "Nickname",
        kind: "Method",
        openid: "openid",
        guid: "Device guid",
        expires: "Expires",
        refreshToken: "refresh_token",
        yes: "yes",
        no: "no",
        minutes: "min",
        expired: "expired",
        wallet: "Quota",
        total: "Total",
        used: "Used",
        avail: "Available",
        frozen: "Frozen",
        walletFail: "Quota unavailable",
        models: "Models",
        colSlot: "Slot",
        colName: "Upstream model",
        colCtx: "Context",
        colOut: "Output",
        colCap: "Caps",
        vision: "vision",
        reasoning: "thinking",
        textOnly: "text",
        refresh: "Refresh",
        renew: "Renew",
        signout: "Sign out",
        importTitle: "Import by hand",
        importTip: "Paste the JSON from the Fish Login app, or just code + guid. Missing guid always means -109.",
        code: "code",
        importBtn: "Exchange",
        importing: "Exchanging…",
        working: "Working…",
        done: "Done",
        fail: "Failed",
        accountFile: "Stored at",
        base: "Gateway",
        accountCount: "Accounts on disk",
        ok: "Status",
        signoutConfirm: "Sign out for real? The local copy is deleted and you have to sign in again.",
        apiHint: "Everything here comes from a loopback-only endpoint.",
        loading: "Loading…",
        langBtn: "中",
        accounts: "Accounts on this device",
        accountsTip: "Switching only changes which one is active; chat and the panel follow it.",
        switchTo: "Use this",
        removeOne: "Delete",
        usingNow: "active",
        removeConfirm: "Delete the local credentials for this account? Others stay.",
        addHint: "To add a second one: open Fish Login, sign in with the other account, then tap Fish code — it appends a row instead of overwriting.",
        emptyAccounts: "None yet",
      },
    }

    function readLang() {
      try {
        const v = String(window.localStorage.getItem(LANG_KEY) || "")
        if (v === "en" || v === "zh") return v
      } catch {
        /* private mode */
      }
      const nav = String(navigator?.language || "zh")
      return nav.toLowerCase().startsWith("en") ? "en" : "zh"
    }

    function makeT(lang) {
      const dict = DICTS[lang] ?? DICTS.zh
      return (key) => (dict[key] !== undefined ? dict[key] : key)
    }

    function fmt(n) {
      return Number.isFinite(Number(n)) ? Number(n).toLocaleString("en-US") : "—"
    }

    const CSS = `
      .lmv-root { padding: 16px 18px 40px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.55; }
      .lmv-head { display: flex; align-items: flex-start; gap: 10px; }
      .lmv-head h1 { margin: 0; font-size: 18px; font-weight: 650; flex: 1; }
      .lmv-sub { margin: 2px 0 14px; color: var(--dsw-alias-label-secondary); }
      .lmv-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; background: var(--dsw-alias-bg-l1, transparent); }
      .lmv-card h2 { margin: 0 0 8px; font-size: 13px; font-weight: 620; letter-spacing: .02em; }
      .lmv-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
      .lmv-kv { display: grid; grid-template-columns: 108px 1fr; gap: 4px 10px; margin: 0; }
      .lmv-kv dt { color: var(--dsw-alias-label-secondary); }
      .lmv-kv dd { margin: 0; font-variant-numeric: tabular-nums; word-break: break-all; }
      .lmv-bar { height: 10px; border-radius: 999px; background: var(--dsw-alias-border-l1); overflow: hidden; margin: 8px 0 6px; }
      .lmv-bar > i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #7c6cf0, #56b6ff); }
      .lmv-num { font-size: 22px; font-weight: 650; font-variant-numeric: tabular-nums; }
      .lmv-muted { color: var(--dsw-alias-label-secondary); }
      .lmv-btn { border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: inherit; border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 13px; cursor: pointer; }
      .lmv-btn:hover { background: var(--dsw-alias-bg-l2, rgba(127,127,127,.08)); }
      .lmv-btn[disabled] { opacity: .5; cursor: default; }
      .lmv-btn.primary { border-color: #7c6cf0; color: #7c6cf0; }
      .lmv-btn.danger { border-color: #d9534f; color: #d9534f; }
      .lmv-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
      .lmv-table th, .lmv-table td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .lmv-table th { color: var(--dsw-alias-label-secondary); font-weight: 500; }
      .lmv-input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 7px 10px; font: inherit; background: transparent; color: inherit; }
      .lmv-input.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
      .lmv-field { margin-bottom: 8px; }
      .lmv-field > span { display: block; margin-bottom: 3px; color: var(--dsw-alias-label-secondary); }
      .lmv-note { margin: 8px 0 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; }
      .lmv-note.ok { background: rgba(70,167,88,.12); color: #46a758; }
      .lmv-note.err { background: rgba(217,83,79,.12); color: #d9534f; }
      .lmv-tip { margin: 8px 0 0; padding: 9px 11px; border-left: 3px solid #7c6cf0; background: rgba(124,108,240,.08); border-radius: 0 8px 8px 0; }
      .lmv-accs { display: flex; flex-direction: column; gap: 8px; }
      .lmv-acc { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; }
      .lmv-acc.on { border-color: #7c6cf0; background: rgba(124,108,240,.07); }
      .lmv-acc-main { flex: 1; min-width: 0; }
      .lmv-acc-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lmv-acc-meta { font-size: 11.5px; font-variant-numeric: tabular-nums; }
      .lmv-acc-tag { font-size: 11px; padding: 2px 9px; border-radius: 999px; color: #7c6cf0; background: rgba(124,108,240,.14); }
      .lmv-acc .lmv-btn { padding: 4px 10px; font-size: 12px; }
    `

    function Card(props) {
      return h("section", { className: "lmv-card" }, props.title ? h("h2", null, props.title) : null, props.children)
    }

    function KV(props) {
      const rows = props.rows.filter(Boolean)
      return h(
        "dl",
        { className: "lmv-kv" },
        rows.map((r, i) => h(React.Fragment, { key: i }, h("dt", null, r[0]), h("dd", null, r[1]))),
      )
    }

    function Dashboard(props) {
      const t = props.t
      const onToggleLang = props.onToggleLang
      const [data, setData] = React.useState(null)
      const [err, setErr] = React.useState("")
      const [busy, setBusy] = React.useState("")
      const [note, setNote] = React.useState(null)
      const [code, setCode] = React.useState("")
      const [guid, setGuid] = React.useState("")
      const [kind, setKind] = React.useState("QC")

      const load = React.useCallback(async function load() {
        try {
          const res = await fetch(`${API}/summary`, { cache: "no-store" })
          const json = await res.json()
          if (json?.ok !== true) throw new Error(json?.reason || `HTTP ${res.status}`)
          setData(json)
          setErr("")
        } catch (error) {
          setErr(String(error?.message ?? error))
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      const call = React.useCallback(
        async function call(kindName, body) {
          setBusy(kindName)
          setNote(null)
          try {
            const res = await fetch(`${API}/${kindName}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body ?? {}),
            })
            const json = await res.json()
            if (json?.ok !== true) throw new Error(json?.reason || `HTTP ${res.status}`)
            setNote({ kind: "ok", text: t("done") })
            setData(json.account && json.account.ok === true ? json.account : null)
            if (!json.account || json.account.ok !== true) await load()
            return json
          } catch (error) {
            setNote({ kind: "err", text: String(error?.message ?? error) })
            return null
          } finally {
            setBusy("")
          }
        },
        [load, t],
      )

      const header = h(
        "div",
        { className: "lmv-head" },
        h("h1", null, t("title")),
        h("button", { className: "lmv-btn", onClick: onToggleLang }, t("langBtn")),
        h("button", { className: "lmv-btn", onClick: () => void load(), disabled: busy !== "" }, t("refresh")),
      )

      if (err !== "" && data === null) {
        return h("div", { className: "lmv-root" }, header, h("p", { className: "lmv-sub" }, err))
      }
      if (data === null) {
        return h("div", { className: "lmv-root" }, header, h("p", { className: "lmv-sub" }, t("loading")))
      }

      const account = data.account ?? null
      const wallet = data.wallet ?? null
      const usedRatio =
        wallet !== null && Number(wallet.total) > 0 ? Math.min(1, Number(wallet.used) / Number(wallet.total)) : 0

      return h(
        "div",
        { className: "lmv-root" },
        header,
        h("p", { className: "lmv-sub" }, t("subtitle")),

        h(
          Card,
          { title: t("account") },
          account === null
            ? h(
                "div",
                null,
                h("p", { style: { margin: 0, fontWeight: 600 } }, t("notLoggedIn")),
                h("p", { className: "lmv-tip" }, t("loginTip")),
              )
            : h(
                "div",
                null,
                h(KV, {
                  rows: [
                    [t("nickname"), account.nickname || "—"],
                    [t("kind"), account.loginTypeName],
                    [t("openid"), account.openidMasked],
                    [t("guid"), account.guidMasked],
                    [
                      t("expires"),
                      account.expiresInMinutes === null
                        ? "—"
                        : account.expiresInMinutes > 0
                          ? `${fmt(account.expiresInMinutes)} ${t("minutes")}`
                          : t("expired"),
                    ],
                    [t("refreshToken"), account.hasRefreshToken ? t("yes") : t("no")],
                  ],
                }),
                h(
                  "div",
                  { className: "lmv-row", style: { marginTop: 10 } },
                  h(
                    "button",
                    { className: "lmv-btn primary", disabled: busy !== "", onClick: () => void call("refresh") },
                    busy === "refresh" ? t("working") : t("renew"),
                  ),
                  h(
                    "button",
                    {
                      className: "lmv-btn danger",
                      disabled: busy !== "",
                      onClick: () => {
                        if (!window.confirm(t("signoutConfirm"))) return
                        void call("signout")
                      },
                    },
                    t("signout"),
                  ),
                ),
              ),
        ),

        h(
          Card,
          { title: `${t("accounts")}（${fmt(data.accountCount)}）` },
          (data.accounts || []).length === 0
            ? h("p", { className: "lmv-muted", style: { margin: 0 } }, t("emptyAccounts"))
            : h(
                "div",
                { className: "lmv-accs" },
                (data.accounts || []).map((a) => {
                  const expired = a.expiresInMinutes !== null && a.expiresInMinutes <= 0
                  const meta = [
                    a.loginTypeName,
                    a.openidMasked,
                    expired
                      ? t("expired")
                      : a.expiresInMinutes === null
                        ? "—"
                        : `${fmt(a.expiresInMinutes)} ${t("minutes")}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                  return h(
                    "div",
                    { className: `lmv-acc${a.active ? " on" : ""}`, key: a.openid || a.openidMasked },
                    h(
                      "div",
                      { className: "lmv-acc-main" },
                      h("div", { className: "lmv-acc-name" }, a.nickname || a.openidMasked || "—"),
                      h("div", { className: "lmv-muted lmv-acc-meta" }, meta),
                    ),
                    a.active
                      ? h("span", { className: "lmv-acc-tag" }, t("usingNow"))
                      : h(
                          "button",
                          {
                            className: "lmv-btn primary",
                            disabled: busy !== "",
                            onClick: () => void call("switch", { openid: a.openid }),
                          },
                          busy === "switch" ? t("working") : t("switchTo"),
                        ),
                    h(
                      "button",
                      {
                        className: "lmv-btn danger",
                        disabled: busy !== "",
                        onClick: () => {
                          if (!window.confirm(t("removeConfirm"))) return
                          void call("signout", { openid: a.openid })
                        },
                      },
                      t("removeOne"),
                    ),
                  )
                }),
              ),
          h("p", { className: "lmv-muted", style: { margin: "8px 0 0" } }, t("accountsTip")),
          h("p", { className: "lmv-tip" }, t("addHint")),
          note === null ? null : h("p", { className: `lmv-note ${note.kind}` }, note.text),
        ),

        h(
          Card,
          { title: t("wallet") },
          data.walletError
            ? h("p", { className: "lmv-note err", style: { marginTop: 0 } }, `${t("walletFail")}：${data.walletError}`)
            : wallet === null
              ? h("p", { className: "lmv-muted", style: { margin: 0 } }, t("notLoggedIn"))
              : h(
                  "div",
                  null,
                  h("div", { className: "lmv-num" }, `${fmt(wallet.avail)} / ${fmt(wallet.total)}`),
                  h("div", { className: "lmv-bar" }, h("i", { style: { width: `${(usedRatio * 100).toFixed(2)}%` } })),
                  h(
                    "div",
                    { className: "lmv-row lmv-muted" },
                    h("span", null, `${t("used")} ${fmt(wallet.used)}`),
                    Number(wallet.frozen) > 0 ? h("span", null, `${t("frozen")} ${fmt(wallet.frozen)}`) : null,
                  ),
                ),
        ),

        h(
          Card,
          { title: t("importTitle") },
          h("p", { className: "lmv-muted", style: { margin: "0 0 10px" } }, t("importTip")),
          h(
            "div",
            { className: "lmv-field" },
            h("span", null, `${t("code")} + guid`),
            h("input", {
              className: "lmv-input mono",
              placeholder: "code",
              value: code,
              onChange: (e) => setCode(e.target.value),
            }),
          ),
          h(
            "div",
            { className: "lmv-field", style: { marginTop: 0 } },
            h("input", {
              className: "lmv-input mono",
              placeholder: "guid (32 hex)",
              value: guid,
              onChange: (e) => setGuid(e.target.value),
            }),
          ),
          h(
            "div",
            { className: "lmv-row", style: { marginTop: 10 } },
            h(
              "button",
              {
                className: "lmv-btn primary",
                disabled: busy !== "" || code.trim() === "" || guid.trim() === "",
                onClick: () => void call("import", { code: code.trim(), guid: guid.trim(), loginType: kind }),
              },
              busy === "import" ? t("importing") : t("importBtn"),
            ),
            h(
              "button",
              { className: "lmv-btn", onClick: () => setKind(kind === "QC" ? "WX" : "QC"), disabled: busy !== "" },
              kind === "QC" ? "QQ" : "微信 / WeChat",
            ),
          ),
          note === null ? null : h("p", { className: `lmv-note ${note.kind}` }, note.text),
        ),

        h(
          Card,
          { title: t("models") },
          h(
            "table",
            { className: "lmv-table" },
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                h("th", null, t("colSlot")),
                h("th", null, t("colName")),
                h("th", null, t("colCtx")),
                h("th", null, t("colOut")),
                h("th", null, t("colCap")),
              ),
            ),
            h(
              "tbody",
              null,
              (data.models || []).map((m) =>
                h(
                  "tr",
                  { key: m.slot },
                  h("td", null, m.slot),
                  h("td", null, m.name),
                  h("td", null, fmt(m.contextWindow)),
                  h("td", null, fmt(m.maxOutput)),
                  h(
                    "td",
                    null,
                    [m.vision ? t("vision") : "", m.reasoning ? t("reasoning") : ""].filter(Boolean).join(" / ") ||
                      t("textOnly"),
                  ),
                ),
              ),
            ),
          ),
        ),

        h(
          Card,
          { title: t("ok") },
          h(KV, {
            rows: [
              [t("base"), data.base || "—"],
              [t("accountCount"), fmt(data.accountCount)],
              [t("accountFile"), data.authFile || "—"],
            ],
          }),
          h("p", { className: "lmv-muted", style: { margin: "8px 0 0" } }, t("apiHint")),
        ),
      )
    }

    /** 语言状态放在根组件里，切了立刻重画，顺手落 localStorage。 */
    function Root(props) {
      const [lang, setLang] = React.useState(readLang)
      const t = React.useMemo(() => makeT(lang), [lang])
      const toggle = React.useCallback(() => {
        setLang((prev) => {
          const next = prev === "zh" ? "en" : "zh"
          try {
            window.localStorage.setItem(LANG_KEY, next)
          } catch {
            /* private mode */
          }
          return next
        })
      }, [])
      return h(Dashboard, { t, onToggleLang: toggle, hostT: props.hostT })
    }

    function PanelIcon() {
      return h(
        "svg",
        { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8 },
        h("path", {
          d: "M3 12c3-5 6-7 9-7s6 2 9 7c-3 5-6 7-9 7s-6-2-9-7z",
          strokeLinecap: "round",
          strokeLinejoin: "round",
        }),
        h("circle", { cx: 12, cy: 12, r: 2.6 }),
      )
    }

    function apply(ctx) {
      let styleEl = null
      if (typeof document !== "undefined") {
        styleEl = document.createElement("style")
        styleEl.textContent = CSS
        document.head.appendChild(styleEl)
      }

      ctx.effect(() => ctx.locale.register(NS, DICTS), "local-marvis: dictionaries")
      const hostT = ctx.locale.bind(NS)

      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: "local-marvis", locale: NS }, () => h(Root, { hostT })),
      )

      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: "local-marvis",
            order: 40,
            locale: NS,
            label: () => hostT("panel"),
          },
          PanelIcon,
        ),
      )

      ctx.effect(
        () => () => {
          if (styleEl !== null && styleEl.parentNode !== null) styleEl.parentNode.removeChild(styleEl)
        },
        "local-marvis: styles",
      )
    }

    return {
      inject: ["slots", "locale"],
      apply,
    }
  },
})

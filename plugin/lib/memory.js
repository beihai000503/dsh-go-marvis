// 「鱼的记忆」面板的服务端半边。
//
// 记忆本身不归这边管：库是 dsh-fish-memory 那个插件在记，一个会话一本
// `%DSH_HOME%/fish-memory/<库名>.json`。这个文件只是**打开那几本库看一眼**，
// 顺手提供删除（收进它的 `deleted`，跟它自己的语义一样，不销毁）、备份、导出。
//
// 为什么不去调它自带的 HTTP 路由：那些路由全部过 `准入`（peer 校验），
// 同一进程里 fetch 也拿不到那个 peer 证据。直接读写文件最省事，代价是自己要
// 保证两件事——**动之前先备份**，写的时候**先写 .tmp 再 rename**。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const CFG_DIR = process.env.DSH_HOME || join(homedir(), ".dsh")
export const STORE_DIR = join(CFG_DIR, "fish-memory")
const BACKUP_DIR = join(CFG_DIR, "fish-memory-backup")
const CFG_PATH = join(CFG_DIR, "fish-memory-config.json")
// 容器里手机存储挂在 /sdcard（启动参数 `-b /storage/emulated/0:/sdcard`）
const EXPORT_ROOT = "/sdcard/Download"

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

const atomicWrite = (path, text) => {
  const tmp = `${path}.panel-tmp`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}

/** 库里的一本（一个会话或一个工作区）。文件名就是 key，库里未必存 sid。 */
const books = () => {
  let names = []
  try {
    names = readdirSync(STORE_DIR).filter((fn) => fn.endsWith(".json"))
  } catch {
    return []
  }
  const out = []
  for (const fn of names) {
    const key = fn.replace(/\.json$/, "")
    const path = join(STORE_DIR, fn)
    const data = readJson(path)
    if (data === null) continue
    const list = Array.isArray(data.memories) ? data.memories : []
    let lastAt = ""
    for (const it of list) {
      const at = String(it?.at ?? it?.createdAt ?? "")
      if (at > lastAt) lastAt = at
    }
    out.push({
      key,
      path,
      count: list.length,
      stable: list.filter((it) => it?.category === "stable_profile").length,
      deleted: Array.isArray(data.deleted) ? data.deleted.length : 0,
      lastAt,
      mtime: statSync(path).mtime,
    })
  }
  out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
  return out
}

/** 面板首页要的几个数。 */
export const overview = () => {
  const list = books()
  let total = 0
  let stable = 0
  let deleted = 0
  let lastAt = ""
  for (const b of list) {
    total += b.count
    stable += b.stable
    deleted += b.deleted
    if (b.lastAt > lastAt) lastAt = b.lastAt
  }
  return { dir: STORE_DIR, books: list, total, stable, deleted, lastAt }
}

const findBook = (key) => books().find((b) => b.key === key) ?? null

/** 一本库里的条目，新到旧。 */
export const entries = (key, limit = 40) => {
  const book = findBook(key)
  if (book === null) return []
  const data = readJson(book.path)
  const list = Array.isArray(data?.memories) ? data.memories : []
  return list
    .slice()
    .sort((a, b) => String(b?.at ?? "").localeCompare(String(a?.at ?? "")))
    .slice(0, limit)
    .map((it) => ({
      id: String(it?.id ?? ""),
      text: String(it?.text ?? it?.内容 ?? ""),
      at: String(it?.at ?? it?.createdAt ?? ""),
      category: String(it?.category ?? ""),
      importance: Number(it?.importance ?? 0),
      tags: Array.isArray(it?.tags) ? it.tags.map(String) : [],
    }))
}

export const entryOf = (key, id) => entries(key, 500).find((it) => it.id === id) ?? null

/**
 * 手动加一条。字段照 fish 自己的形状写（`at` 用 UTC ISO、重要度 ≥1 记成常驻），
 * 这样它下一轮注入、去重、淡忘全都认得，不用为面板开特例。
 */
export const addEntry = (key, text, importance = 0.5) => {
  const body = String(text ?? "").trim()
  if (body === "") return { ok: false, message: "正文空了" }
  const book = findBook(key)
  if (book === null) return { ok: false, message: "没这本库" }
  const data = readJson(book.path)
  if (data === null) return { ok: false, message: "库读不出来" }
  if (!Array.isArray(data.memories)) data.memories = []
  if (!Array.isArray(data.deleted)) data.deleted = []
  if (!Array.isArray(data.traces)) data.traces = []
  backupBook(book)
  const imp = Number(importance) >= 1 ? 1 : 0.5
  const now = new Date().toISOString()
  data.memories.push({
    id: randomUUID(),
    text: body,
    at: now,
    createdAt: now,
    category: imp >= 1 ? "stable_profile" : "event",
    importance: imp,
    emotion: null,
    tags: [],
    source: "她自己加的",
    reinforcedAt: null,
    lastReinforcedDay: null,
  })
  atomicWrite(book.path, JSON.stringify(data, null, 2))
  return { ok: true }
}

/** 动数据之前先整本拷一份，跟它自己的「销毁前另存」一个道理。 */
const backupBook = (book) => {
  try {
    mkdirSync(BACKUP_DIR, { recursive: true })
    const path = join(BACKUP_DIR, `panel-${stamp()}-${book.key}.json`)
    copyFileSync(book.path, path)
    return path
  } catch {
    return ""
  }
}

/** 改一条记忆的正文：只动 text，别的一个字段都不碰。 */
export const saveText = (key, id, text) => {
  const book = findBook(key)
  if (book === null) return { ok: false, message: "没这本库" }
  const data = readJson(book.path)
  if (data === null || !Array.isArray(data.memories)) return { ok: false, message: "库读不出来" }
  const item = data.memories.find((it) => String(it?.id ?? "") === id)
  if (item === undefined) return { ok: false, message: "没这条" }
  backupBook(book)
  item.text = text
  item.editedAt = new Date().toISOString()
  atomicWrite(book.path, JSON.stringify(data, null, 2))
  return { ok: true }
}

/** 删一条：跟它自己的删除一样，收进 deleted，不销毁（手滑还找得回来）。 */
export const remove = (key, id) => {
  const book = findBook(key)
  if (book === null) return { ok: false, message: "没这本库" }
  const data = readJson(book.path)
  if (data === null || !Array.isArray(data.memories)) return { ok: false, message: "库读不出来" }
  const at = data.memories.findIndex((it) => String(it?.id ?? "") === id)
  if (at < 0) return { ok: false, message: "没这条" }
  backupBook(book)
  const [item] = data.memories.splice(at, 1)
  if (!Array.isArray(data.deleted)) data.deleted = []
  data.deleted.push({ ...item, removedAt: new Date().toISOString() })
  atomicWrite(book.path, JSON.stringify(data, null, 2))
  return { ok: true }
}

/** 整本备份：全部库 + 配置，塞进一个带时间戳的夹子。 */
export const backupAll = () => {
  const dir = join(BACKUP_DIR, `panel-${stamp()}`)
  mkdirSync(dir, { recursive: true })
  let n = 0
  for (const b of books()) {
    try {
      copyFileSync(b.path, join(dir, `${b.key}.json`))
      n++
    } catch {
      /* 拷不动就算了，别把整次备份弄挂 */
    }
  }
  if (existsSync(CFG_PATH)) {
    try {
      copyFileSync(CFG_PATH, join(dir, "fish-memory-config.json"))
    } catch {
      /* 同上 */
    }
  }
  return { dir, books: n }
}

/** 导出到手机存储，用户能拿文件管理器看到。 */
export const exportAll = () => {
  const dir = join(EXPORT_ROOT, `鱼的记忆-${stamp()}`)
  mkdirSync(dir, { recursive: true })
  const all = { exportedAt: new Date().toISOString(), dir: STORE_DIR, books: [] }
  for (const b of books()) {
    const data = readJson(b.path)
    const one = {
      key: b.key,
      count: b.count,
      memories: Array.isArray(data?.memories) ? data.memories : [],
      deleted: Array.isArray(data?.deleted) ? data.deleted : [],
    }
    all.books.push(one)
    // 每本再单独留一份原文件，出事能回滚
    try {
      copyFileSync(b.path, join(dir, `${b.key}.json`))
    } catch {
      /* 拷不动不影响合并那份 */
    }
  }
  writeFileSync(join(dir, "全部.json"), JSON.stringify(all, null, 2), "utf8")
  if (existsSync(CFG_PATH)) {
    try {
      copyFileSync(CFG_PATH, join(dir, "fish-memory-config.json"))
    } catch {
      /* 同上 */
    }
  }
  return { dir, books: all.books.length }
}

/**
 * 给人看的短时间：2026-12-26 18:20。
 * 库里存的是 UTC（`new Date().toISOString()`），容器时区是 Asia/Shanghai，
 * 所以必须过一遍 Date 再取本地字段，直接截字符串会差八小时。
 */
export const shortTime = (iso) => {
  const s = String(iso ?? "")
  if (s === "") return ""
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return s.slice(0, 16).replace("T", " ")
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// ───────────────────────── 跨会话（按工作区） ─────────────────────────
//
// fish 默认「按会话存」：一本库对一个会话，新开一个对话挂的是空库——聊了半天
// 换个对话它就全不记得了。它自己有一条「按工作区」的模式：同一个工作区里的所有
// 会话共用一本 `ws_<工作区目录名>.json`。切模式本身不搬记忆，所以要先并一份。
//
// 这里做的就是那个「并一份」：照它自己的规则——按正文去重、时间取较早的、
// id 撞了换新的、来源写进 source。旧库一律留着不动，出问题还能退回去。

const cfgOf = () => readJson(CFG_PATH) ?? {}

/** 现在按会话还是按工作区（fish 配置里那个 `模式` 字段）。 */
export const modeOf = () => (String(cfgOf().模式 ?? "session") === "workspace" ? "workspace" : "session")

/** 会话 id → 工作区目录名。跟 fish 的 `扫会话目录` 同一套认法（两种前缀都记）。 */
const sessionWorkspaces = () => {
  const map = new Map()
  const root = join(CFG_DIR, "sessions")
  let wsDirs = []
  try {
    wsDirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return map
  }
  for (const ws of wsDirs) {
    let sids = []
    try {
      sids = readdirSync(join(root, ws), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      continue
    }
    for (const sid of sids) {
      map.set(sid, ws)
      if (sid.startsWith("session-")) map.set(sid.slice("session-".length), ws)
      else map.set(`session-${sid}`, ws)
    }
  }
  return map
}

/**
 * 把「按会话」的库并进各自工作区那一本，然后把模式切成 workspace。
 *
 * 只并认得出工作区的库；认不出的（工作区目录里已经没有这间会话了）原样留着，
 * 免得把还想要的东西挪到看不见的地方。目标库原有的条目先读进来再并，不覆盖。
 */
export const promoteToWorkspace = () => {
  const bySession = sessionWorkspaces()
  const groups = new Map()
  for (const b of books()) {
    if (b.key.startsWith("ws_")) continue
    const ws = bySession.get(b.key)
    if (ws === undefined) continue
    if (!groups.has(ws)) groups.set(ws, [])
    groups.get(ws).push(b)
  }
  if (groups.size === 0) return { ok: false, message: "认不出这些库属于哪个工作区" }

  mkdirSync(BACKUP_DIR, { recursive: true })
  const done = []
  for (const [ws, list] of groups) {
    const file = `ws_${String(ws).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`
    const target = join(STORE_DIR, file)
    const existing = existsSync(target) ? readJson(target) : null
    const base = existing ?? { version: 2, purgeEpoch: "", policy: {}, memories: [], traces: [], deleted: [] }
    if (existing !== null) {
      try {
        copyFileSync(target, join(BACKUP_DIR, `panel-${stamp()}-${file}`))
      } catch {
        /* 备份失败不拦着：每本旧库都还在，随时能退回去 */
      }
    }

    const seen = new Set()
    const merged = []
    for (const it of Array.isArray(base.memories) ? base.memories : []) {
      const text = String(it?.text ?? "").trim()
      if (text === "" || seen.has(text)) continue
      seen.add(text)
      merged.push(it)
    }
    const before = merged.length
    let dup = 0
    for (const b of list) {
      const data = readJson(b.path)
      for (const it of Array.isArray(data?.memories) ? data.memories : []) {
        const text = String(it?.text ?? "").trim()
        if (text === "") continue
        if (seen.has(text)) {
          dup++
          continue
        }
        seen.add(text)
        const copy = { ...it, id: randomUUID() }
        copy.source = copy.source ? `${copy.source}（并自 ${b.key}）` : `并自 ${b.key}`
        merged.push(copy)
      }
    }
    base.memories = merged
    atomicWrite(target, JSON.stringify(base, null, 2))
    done.push({ ws, file, added: merged.length - before, dup, total: merged.length })
  }

  const cfg = cfgOf()
  cfg.模式 = "workspace"
  atomicWrite(CFG_PATH, JSON.stringify(cfg, null, 2))
  return { ok: true, done }
}

// 设备指纹 —— qimei36 与 uskey 出票（2026-12-18 之后唯一能过风控的本地路径）
//
// 上游 `/v1/chat/completions` 会校验 `Ual-Access-MarvisExt.uskey` 是否按**本次请求上下文**
// （busInfo：conv / resp / scene / model / nonce / originOpenID）现签：
//   · 随机 376 字节 uskey（0.7.x 以前那套）第一次请求就 4100404；
//   · 官方 Beacon SDK 现签的 524 字符票 2026-12-18 起也被拒；
//   · 只认 local-uskey.js 这份 504 字符的（MiraiHub 算法，与 uskey_local.py 逐字节一致）。
//
// qimei36 必须 36 hex、**而且必须是 Beacon 真的发过的值**：随手编一个 36 hex 也是
// 4100404（2026-12-19 实测：随机值三次全 403，换成真值立刻 200）。
//
// 0.9.2 起这条收紧：**一枚值只在取它的那台设备上算数**。
//   · 盘上那枚落盘时记下 `qimei36.txt.origin`（就是 process.platform）；
//   · 系统和本机对不上（比如 Windows 上取的、拿到 Linux 的容器里用）就不认，跳过；
//   · 没有 origin 的旧文件只在 win32 上沿用（桌面上那枚历史值），Linux/Android 上不认
//     —— 手机装上就该是「没有指纹」，而不是偷偷用电脑那枚。
// 要真能让手机聊起来，只能靠「鱼登录」把**这台手机自己的**那枚交过来（setQimei36，
// 打 user 标记，落盘时也记 origin）。

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mintUskey } from "./local-uskey.js"
import { createHash } from "node:crypto"
import { generateQimei } from "./qimei/qimei-client.mjs"
import { qimeiConfig } from "./qimei/qimei-default-loader.mjs"

let qimeiCache = null

/** 插件包内自带的真值（和本地签票算法一起发出去，不联网取）。 */
const BUNDLED = path.join(path.dirname(fileURLToPath(import.meta.url)), "qimei36.default.txt")

/**
 * 用户/外部 App 送进来的值。
 *
 * 0.8.3 及以前只有一个 sidecar 标记（generated / ours），而「自带真值永远优先」
 * 会把盘上任何别的值顶掉 —— 那样「鱼登录」把 qimei36 交过来也存不住。
 * 0.8.4 起多认一个 `user` 标记：见到它就按人给的来，不再被包内真值覆盖。
 */
const USER_MARK = "user"

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

/** qimei36 的落盘位置（与登录态同级，权限 0600）。 */
export function qimeiFile() {
  return path.join(dshHome(), "marvis-mobile", "qimei36.txt")
}

/** 我们生成（而不是用户/真值）的标记。有它才允许被自带真值覆盖。 */
function generatedMarkFile() {
  return `${qimeiFile()}.generated`
}

/** 这枚值是在哪种系统上取的（win32 / linux / darwin）。老文件没有这一份。 */
function originFile() {
  return `${qimeiFile()}.origin`
}

function originOf() {
  try {
    return fs.readFileSync(originFile(), "utf8").trim()
  } catch {
    return ""
  }
}

/** 本机平台标记 */
function platformTag() {
  return String(process.platform)
}

/**
 * 盘上那枚是不是本机取的？
 *
 * 有 origin：逐字比。没有 origin：只在 win32 上认（0.9.1 及以前的桌面值都没记
 * origin）；手机上那种「跟着包装进来」的同名文件一律不认。
 */
function diskBelongsToThisDevice() {
  const origin = originOf()
  if (origin !== "") return origin === platformTag()
  return platformTag() === "win32"
}

/** sidecar 里写的是什么：generated / ours / user / 空（没有标记） */
function markerOf() {
  try {
    return fs.readFileSync(generatedMarkFile(), "utf8").trim()
  } catch {
    return ""
  }
}

function readHex(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim()
    if (/^[0-9a-f]{36}$/i.test(text)) return text.toLowerCase()
  } catch {
    /* 没有就继续 */
  }
  return ""
}

/** @param {"generated" | "ours" | "user"} mark 这个值是谁放的 */
function writeToDisk(file, value, mark) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, value, { encoding: "utf8", mode: 0o600 })
    fs.renameSync(tmp, file)
    // 标记写 "ours"：这个文件是我们放的（自带真值），不是用户手填的。
    // 0.8.0 及以前只写文件、不写标记，那种「无标记的旧文件」按我们的处理。
    fs.writeFileSync(generatedMarkFile(), mark, "utf8")
    // 记下这枚值是在哪种系统上取的，换个系统就不认（见 diskBelongsToThisDevice）
    fs.writeFileSync(originFile(), platformTag(), "utf8")
  } catch {
    /* 落盘失败就用内存里的，本次运行不受影响 */
  }
}

/**
 * 设备 qimei36（36 hex）。
 *
 * 顺序：MARVIS_QIMEI36 → **外部送进来的值（user 标记）** → 盘上已有的值 →
 * 插件自带真值（只在上面都没有时兜底）→ 现场生成。
 *
 * 为什么 user 排第二：0.8.4 起「鱼登录」可以把手机上的 qimei36 一起交过来
 * （`setQimei36`），那是比盘上任何死值都新的东西。
 *
 * 为什么自带真值降到「兜底」：0.9.1 及以前它排第一，只要包里有值就顶掉盘上的，
 * 手机于是永远在用电脑那枚（2026-12-25 查出来的那个 403 就是这么来的）。现在它
 * 只在盘上没有可用值时出场，并且**仍然负责顶掉 0.8.0 留下的那个现场生成的假值**。
 *
 * 为什么「别的设备带过来的值」不直接丢掉：丢掉就只剩现场生成，那一枚上游**必拒**
 * （4100404）。所以照用，但 origin 对不上时把来源标成 inherited，面板上如实写
 * 「电脑端带过来的」——让人知道该换，而不是让人连不上。
 */
export function qimei36() {
  if (qimeiCache !== null) return qimeiCache

  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (/^[0-9a-f]{36}$/i.test(env)) {
    qimeiCache = env.toLowerCase()
    return qimeiCache
  }

  const file = qimeiFile()
  const onDisk = readHex(file)
  const bundled = readHex(BUNDLED)
  const mark = markerOf()

  if (onDisk !== "" && mark === USER_MARK) {
    qimeiCache = onDisk
    return qimeiCache
  }

  // 0.8.0 现场生成过假值：有真值就把它顶掉
  if (onDisk !== "" && mark === "generated" && bundled !== "") {
    writeToDisk(file, bundled, "ours")
    qimeiCache = bundled
    return qimeiCache
  }

  if (onDisk !== "") {
    if (originOf() === "") writeToDisk(file, onDisk, mark === "generated" ? "generated" : "ours")
    qimeiCache = onDisk
    return qimeiCache
  }

  // 盘上是别的设备带过来的值（或者压根没有）→ 先看包内兜底
  if (bundled !== "") {
    writeToDisk(file, bundled, "ours")
    qimeiCache = bundled
    return qimeiCache
  }

  const fresh = randomBytes(18).toString("hex")
  writeToDisk(file, fresh, "generated")
  qimeiCache = fresh
  return qimeiCache
}

/**
 * 收下一个外部给的 qimei36（「鱼登录」App 送来的、或者面板上手填的）。
 *
 * 只收 36 hex —— 格式不对当场返回 null，不写盘。写进去之后打上 `user` 标记，
 * 重启也不会被包内自带真值顶掉。
 *
 * @param {string} value
 * @returns {string | null} 收下的值（小写），格式不对返回 null
 */
export function setQimei36(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(v)) return null
  writeToDisk(qimeiFile(), v, USER_MARK)
  // 外面塞进来的值不知道是哪个号的，主人记号一并清掉，别让它冒充某个号的。
  writeOwner("")
  qimeiCache = v
  return v
}

/**
 * 记下「盘上这枚是哪个号申的」。
 *
 * 为什么要记：saveAccount 以前不看来源，把「当前手上这枚」直接记到号名下，
 * 结果编包机器那枚、别的号那枚都成了「它有指纹」，ensureAccountFingerprint
 * 一看有值就跳过申请 —— 手机于是永远自己申请不起来（2027-01-02 差点栽这儿）。
 *
 * @param {string} openid
 */
export function markFingerprintOwner(openid) {
  writeOwner(openid)
}

function writeOwner(openid) {
  try {
    const file = `${qimeiFile()}.owner`
    const id = String(openid ?? "").trim()
    if (id === "") {
      fs.rmSync(file, { force: true })
      return
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, id, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* 记不下就算了，最多下次多申一枚 */
  }
}

/** 盘上这枚是谁申的（不知道就是空串）。 */
export function fingerprintOwner() {
  try {
    return fs.readFileSync(`${qimeiFile()}.owner`, "utf8").trim()
  } catch {
    return ""
  }
}

/**
 * 现在用的是哪一份、从哪来的 —— 面板/诊断用。
 *
 * @returns {{ value: string, source: "env" | "user" | "bundled" | "generated" | "disk" | "inherited" }}
 */
export function qimei36Info() {
  const value = qimei36()
  const env = String(process.env.MARVIS_QIMEI36 || "").trim().toLowerCase()
  if (/^[0-9a-f]{36}$/.test(env) && env === value) return { value, source: "env" }
  const mark = markerOf()
  if (mark === USER_MARK) return { value, source: "user" }

  // origin 记着这枚值是在哪种系统上取的；跟当前平台对不上 = 别的设备带过来的。
  const origin = originOf()
  if (origin !== "" && origin !== platformTag()) return { value, source: "inherited" }

  if (readHex(BUNDLED) === value) return { value, source: "bundled" }
  if (mark === "generated") return { value, source: "generated" }
  return { value, source: "disk" }
}

/** 只给测试用：清掉内存缓存，模拟「进程重启」。 */
export function __resetQimeiCache() {
  qimeiCache = null
}

/**
 * 丢掉内存里那枚缓存，下次 `qimei36()` 重新按优先级读一遍。
 *
 * 切号 / 退出登录后必须调一次：盘上的文件没变，可「哪个号的指纹」变了。
 * 不丢缓存的话，新号第一轮还是拿着上一个号那枚出门——上游那边就是 4100404。
 */
export function resetQimei() {
  qimeiCache = null
}

/**
 * 把一个号自己的指纹装进来（切号时用）。
 *
 * 值不对就不动盘、不清缓存，返回 null —— 让调用方知道「这个号没带指纹」，
 * 于是它照常走盘上那份兜底，而不是被清成空。
 *
 * @param {string} value
 * @returns {string | null}
 */
export function useQimeiOf(value) {
  const v = String(value ?? "").trim().toLowerCase()
  if (!/^[0-9a-f]{36}$/.test(v)) return null
  if (readHex(qimeiFile()) === v) {
    // 盘上已经是这枚了：只要把缓存对齐，不用重写文件（省得动 mtime）
    qimeiCache = v
    return v
  }
  return setQimei36(v)
}

/**
 * 按本次请求上下文签一张 uskey（504 字符）。
 *
 * @param {{ guid?: string, openid?: string, loginType?: string }} acct
 * @param {{ busInfo: string }} identity
 * @returns {string}
 */
export function uskeyOf(acct, identity) {
  const busInfo = String(identity?.busInfo ?? "")
  if (busInfo === "") throw new Error("uskeyOf 需要 identity.busInfo（请求上下文不能为空）")
  const qimei = qimei36()
  return mintUskey(qimei, busInfo)
}

/** 从 openid 派生一枚单播 MAC：同一个号永远同一枚，换号就换设备。 */
function macForOpenid(openid, generation = 0) {
  // 第 0 代沿用老盐（已经谈通的号别换）；被风控拦了才递增，上游按 MAC 给号。
  const salt = Number(generation) > 0 ? `marvis-local-mac:${generation}:` : "marvis-local-mac:"
  const digest = createHash("sha256").update(salt + String(openid ?? "")).digest()
  const mac = Buffer.from(digest.subarray(0, 6))
  mac[0] = (mac[0] & 0xfe) | 0x02
  return mac.toString("hex")
}

/**
 * 真去上游申请一枚 qimei36（Beacon 那套协议，纯 JS 现签）。
 *
 * 为什么要这一步：上游只认「Beacon 真的发过」的值。以前手机上拿不到，只能靠
 * 「鱼登录」从登录页 Cookie 里碰运气捡，捡不到就退回编包那枚 —— 于是每轮都是
 * 4100404（2027-01-02 手机上撞的就是这个）。桌面插件早有一套纯 JS 的申请客户端，
 * 这里直接调用它，用 openid 派生 MAC，向 snowflake 真发一次请求换回一枚。
 *
 * 拿到就落盘（打 user 标记，重启不会被包内真值顶掉）；失败返回 ""，调用方照常兜底。
 *
 * @param {string} openid
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<string>} 36 hex，失败为空串
 */
export async function mintQimeiFor(openid, opts = {}) {
  const id = String(openid ?? "")
  if (id === "") return ""
  const config = qimeiConfig()
  if (!config) return ""

  // 换盐重申请：被风控拦了才走这条。上游按 MAC 给号，同一枚 MAC 申请几次
  // 都是同一个号（2027-01-02 实测），所以「再申请一次」必须换 MAC 才有意义。
  const generation = opts.forceNew === true ? nextGeneration(id) : readGeneration(id)
  try {
    // generateQimei 返回的是解码后的包（{ qimei36, fields }），不是裸字符串
    const result = await generateQimei(macForOpenid(id, generation), config, { timeoutMs: opts.timeoutMs ?? 8000 })
    const v = String(result?.qimei36 ?? result ?? "").trim().toLowerCase()
    if (!/^[0-9a-f]{36}$/.test(v)) return ""
    writeToDisk(qimeiFile(), v, USER_MARK)
    writeOwner(id)
    if (generation > 0) writeGeneration(id, generation)
    qimeiCache = v
    return v
  } catch {
    return ""
  }
}

/** 每个号用的盐代数，存在 auth.json 旁边的 sidecar 里（不污染 auth.json）。 */
function generationFile() {
  return path.join(dshHome(), "marvis-mobile", "qimei-generations.json")
}

function readGenerationMap() {
  try {
    const j = JSON.parse(fs.readFileSync(generationFile(), "utf8"))
    return j !== null && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function readGeneration(openid) {
  const n = Number(readGenerationMap()[openid] ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function nextGeneration(openid) {
  return readGeneration(openid) + 1
}

function writeGeneration(openid, generation) {
  try {
    const map = readGenerationMap()
    map[openid] = generation
    fs.mkdirSync(path.dirname(generationFile()), { recursive: true, mode: 0o700 })
    const tmp = `${generationFile()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 })
    fs.renameSync(tmp, generationFile())
  } catch {
    /* 写不进去就下次还是老盐，不致命 */
  }
}

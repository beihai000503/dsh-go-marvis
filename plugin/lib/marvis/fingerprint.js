// 设备指纹 —— qimei36 与 uskey 出票（2026-12-18 之后唯一能过风控的本地路径）
//
// 上游 `/v1/chat/completions` 会校验 `Ual-Access-MarvisExt.uskey` 是否按**本次请求上下文**
// （busInfo：conv / resp / scene / model / nonce / originOpenID）现签：
//   · 随机 376 字节 uskey（0.7.x 以前那套）第一次请求就 4100404；
//   · 官方 Beacon SDK 现签的 524 字符票 2026-12-18 起也被拒；
//   · 只认 local-uskey.js 这份 504 字符的（MiraiHub 算法，与 uskey_local.py 逐字节一致）。
//
// qimei36 必须 36 hex、**而且必须是 Beacon 真的发过的值**：随手编一个 36 hex 也是
// 4100404（2026-12-19 实测：随机值三次全 403，换成真值立刻 200）。手机上拿不到
// Marvis 客户端的数据，所以可以自带一份真值（qimei36.default.txt，可选，见同名 .example），首次运行时
// 落到 $DSH_HOME/marvis-mobile/qimei36.txt；用户自己放的值优先，不覆盖。

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mintUskey } from "./local-uskey.js"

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
  } catch {
    /* 落盘失败就用内存里的，本次运行不受影响 */
  }
}

/**
 * 设备 qimei36（36 hex）。
 *
 * 顺序：MARVIS_QIMEI36 → **外部送进来的值（user 标记）** → 插件自带真值 → 盘上已有的值 → 现场生成。
 *
 * 为什么自带真值优先：0.8.0 在手机上现场生成过一个假值，那个值换来的是 403；
 * 升级后必须把它顶掉，否则用户的手机永远连不上。sidecar 标记用来记住
 * 「这文件是我们放的」，用户真要自己填，把标记（`qimei36.txt.generated`）删掉即可。
 *
 * 为什么 user 标记要排第二：0.8.4 起「鱼登录」可以把手机上的 qimei36 一起交过来
 * （`setQimei36`），那是比包内死值更新的东西。只认带 `user` 标记的文件，
 * 这样自带真值仍然能顶掉 0.8.0 留下的假值，两者不打架。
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

  if (onDisk !== "" && markerOf() === USER_MARK) {
    qimeiCache = onDisk
    return qimeiCache
  }

  if (bundled !== "" && onDisk !== bundled) {
    writeToDisk(file, bundled, "ours")
    qimeiCache = bundled
    return qimeiCache
  }

  if (onDisk !== "") {
    if (bundled !== "") writeToDisk(file, onDisk, "ours")
    qimeiCache = onDisk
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
  qimeiCache = v
  return v
}

/**
 * 现在用的是哪一份、从哪来的 —— 面板/诊断用。
 *
 * @returns {{ value: string, source: "env" | "user" | "bundled" | "generated" | "disk" }}
 */
export function qimei36Info() {
  const value = qimei36()
  const env = String(process.env.MARVIS_QIMEI36 || "").trim().toLowerCase()
  if (/^[0-9a-f]{36}$/.test(env) && env === value) return { value, source: "env" }
  const mark = markerOf()
  if (mark === USER_MARK) return { value, source: "user" }
  if (readHex(BUNDLED) === value) return { value, source: "bundled" }
  if (mark === "generated") return { value, source: "generated" }
  return { value, source: "disk" }
}

/** 只给测试用：清掉内存缓存，模拟「进程重启」。 */
export function __resetQimeiCache() {
  qimeiCache = null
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

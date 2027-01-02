// qimei 申请配置的读取端（与桌面插件 qimei-default.json 同一份内容）。
//
// 单独一个文件是为了让 fingerprint.js 用**同步**方式拿配置：指纹链被 provider 的
// 同步路径直接调用（签名头、诊断行），配置很小，启动读一次缓存在内存里就够。

import fs from "node:fs"
import { fileURLToPath } from "node:url"

const CONFIG_PATH = fileURLToPath(new URL("./qimei-default.json", import.meta.url))

let cached = null
let tried = false

/** 读一次配置；读不出来返回 null（调用方据此跳过「自己申请」这条）。 */
export function qimeiConfig() {
  if (tried) return cached
  tried = true
  try {
    cached = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))
  } catch {
    cached = null
  }
  return cached
}

/** 只给测试用：让下次重新读一遍。 */
export function __resetQimeiConfig() {
  tried = false
  cached = null
}

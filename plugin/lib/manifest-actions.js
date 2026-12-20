// 让「鱼·导入凭证」这枚胶囊真能消失。
//
// 桥接那边没有「按条件隐藏某一枚胶囊」的接口——`ui.json` 的 `plugins.seats`
// 只能整包藏，藏不到单枚。能动的只有两处：
//
//   ① 清单（package.json 的 dshGo.contributes.composer.actions）里有没有这一条；
//   ② 宿主半侧有没有注册 `on("import-code")` → 没有就 `ready: false`（置灰）。
//
// 只有 ① 是真消失。桥接读清单不是启动时读一次：它按 `mtime:size` 作戳，
// 文件一变下次扫清单就是新的（`native/core.js` 的 `#manifest`）。所以这里
// 直接改自己的 package.json——**原地原子替换**，写坏了就退回 ②。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ACTION_ID = "import-code"

// 测试要能改一份副本，别去动真正在跑的那份清单。
const PKG_PATH = process.env.LMV_PKG_PATH || fileURLToPath(new URL("../package.json", import.meta.url))

function readPkg() {
  return JSON.parse(fs.readFileSync(PKG_PATH, "utf8"))
}

function writePkg(pkg) {
  // 先写同目录临时文件再 rename：中途断电也不会留下半个 JSON。
  const tmp = `${PKG_PATH}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(pkg, null, 2)}\n`, "utf8")
  fs.renameSync(tmp, PKG_PATH)
}

function actionsOf(pkg) {
  const list = pkg?.dshGo?.contributes?.["composer.actions"]
  return Array.isArray(list) ? list : undefined
}

/** 这条导入凭证的原始定义，藏掉的时候得留着，回头原样放回去。 */
export function importActionSpec() {
  try {
    const found = actionsOf(readPkg())?.find((a) => a?.id === ACTION_ID)
    if (found !== undefined) return found
  } catch {
    /* 读不出来就退回内置的 */
  }
  return { id: ACTION_ID, label: { zh: "鱼·导入凭证", en: "Fish code" }, icon: "qq" }
}

/**
 * 把「鱼·导入凭证」摆上或撤下。返回 `"hidden"` / `"shown"`（清单已经是目标状态），
 * 或者 `false`（改不动，调用方该退回置灰那条路）。
 */
export function setImportActionVisible(visible) {
  // 测试里把这条打开：别去动真正在跑的那份清单。
  if (process.env.LMV_MANIFEST_READONLY === "1") return false
  try {
    const pkg = readPkg()
    const list = actionsOf(pkg)
    if (list === undefined) return false
    const has = list.some((a) => a?.id === ACTION_ID)
    if (visible && !has) {
      // 放回最前面——它是登录相关的那枚，顺序上本来就该靠前
      pkg.dshGo.contributes["composer.actions"] = [importActionSpec(), ...list]
    } else if (!visible && has) {
      pkg.dshGo.contributes["composer.actions"] = list.filter((a) => a?.id !== ACTION_ID)
    } else {
      return visible ? "shown" : "hidden"
    }
    writePkg(pkg)
    return visible ? "shown" : "hidden"
  } catch {
    return false
  }
}

/** 现在清单里到底有没有这一条。 */
export function importActionListed() {
  try {
    return actionsOf(readPkg())?.some((a) => a?.id === ACTION_ID) === true
  } catch {
    return true
  }
}

export { PKG_PATH }

// 工具目录代理（2026-12-31 傍晚上游把 tools 数量压到最多 2 个）
//
// 上游实测：单个工具无论名字都 200，2 个工具 200，3 个工具就 403/4100406。
// 解法：手机上 DSH Go 给的 >2 个工具压成一个代理工具 dsh_tool，description 里带
// 完整目录和参数 schema；模型通常会直接调真实工具名（原样放行），也可能调
// dsh_tool({name, arguments})，由 decodeProxyToolCall 还原真实工具名 + 参数串。

export const PROXY_TOOL_NAME = "dsh_tool"

export function buildToolProxy(tools) {
  if (!Array.isArray(tools)) return null
  const fns = tools.filter((t) => t && t.type === "function" && t.function && typeof t.function.name === "string" && t.function.name !== "")
  if (fns.length <= 2) return null
  const realNames = new Set(fns.map((t) => t.function.name))
  const catalog = fns.map((t) => {
    const fn = t.function
    const description = String(fn.description ?? "").replace(/\s+/g, " ").slice(0, 240)
    return `- ${fn.name}: ${description} | parameters=${JSON.stringify(fn.parameters ?? {})}`
  }).join("\n")
  const tool = {
    type: "function",
    function: {
      name: PROXY_TOOL_NAME,
      description:
        "调用 DSH 会话里的一个真实工具：name 填工具名，arguments 填符合该工具 parameters 的参数对象。每次只调用一个。可用工具：\n" +
        catalog,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "要调用的真实工具名" },
          arguments: { type: "object", description: "该工具的参数对象", additionalProperties: true },
        },
        required: ["name", "arguments"],
        additionalProperties: false,
      },
    },
  }
  return { tool, realNames, name: PROXY_TOOL_NAME, catalogChars: catalog.length }
}

export function decodeProxyToolCall(name, argumentsText, realNames) {
  const rawName = String(name ?? "")
  const rawArgs = typeof argumentsText === "string" ? argumentsText : JSON.stringify(argumentsText ?? {})
  if (rawName !== PROXY_TOOL_NAME) return { name: rawName, arguments: rawArgs }
  try {
    const parsed = JSON.parse(rawArgs || "{}")
    const actualName = String(parsed?.name ?? "")
    if (!(realNames instanceof Set) || !realNames.has(actualName)) return { name: rawName, arguments: rawArgs }
    let inner = parsed?.arguments
    if (typeof inner === "string") {
      try { inner = JSON.parse(inner) } catch { /* 保持字符串 */ }
    }
    if (inner === undefined || inner === null) inner = {}
    return { name: actualName, arguments: typeof inner === "string" ? inner : JSON.stringify(inner) }
  } catch {
    return { name: rawName, arguments: rawArgs }
  }
}

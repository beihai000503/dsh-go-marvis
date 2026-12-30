// 设备级请求闸门 —— 移植自 zhuweiyou/magpie-marvis v0.17.0（src/marvis/request-gate.mjs）。
//
// 不按时间锁死账号：撞 4100404 后由宿主换号/重试，闸门只负责压住瞬间突发，
// 避免同一设备在几秒内被连打导致上游累计风控。
//
// 2026-12-29：手机端 403 那场「对照探针也被拦」的脏数据，就是插件自己一口气
// 连打七八个小请求撞出来的。这里让每一次打上游（正主、重试、探针、自检、看图）
// 都先过闸门排队，再也不会自己把自己拦死。

const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_WINDOW_MS = 5_000
const DEFAULT_MAX_STARTS = 2
const DEFAULT_WAIT_MS = 10_000

function intEnv(name, def) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def
}

export function gateConfig() {
  return {
    maxConcurrent: intEnv("MARVIS_REQ_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT),
    windowMs: intEnv("MARVIS_REQ_WINDOW_MS", DEFAULT_WINDOW_MS),
    maxStarts: intEnv("MARVIS_REQ_MAX_STARTS", DEFAULT_MAX_STARTS),
    waitMs: intEnv("MARVIS_REQ_WAIT_MS", DEFAULT_WAIT_MS),
  }
}

/** 按设备 guid 隔离的 FIFO 请求闸门 */
export function createRequestGate(config = gateConfig()) {
  /** @type {Map<string, { active: number, started: number[], waiters: Array<{ resolve: () => void, reject: (err: Error) => void, timer: any, done: boolean }> }>} */
  const states = new Map()

  const stateOf = (key) => {
    let st = states.get(key)
    if (!st) {
      st = { active: 0, started: [], waiters: [], wakeTimer: null }
      states.set(key, st)
    }
    return st
  }

  const prune = (st, now) => {
    const cutoff = now - config.windowMs
    while (st.started.length && st.started[0] <= cutoff) st.started.shift()
  }

  const pump = (key, now = Date.now()) => {
    const st = stateOf(key)
    prune(st, now)
    while (st.waiters.length && st.active < config.maxConcurrent && st.started.length < config.maxStarts) {
      const next = st.waiters.shift()
      if (!next || next.done) continue
      clearTimeout(next.timer)
      next.done = true
      st.active += 1
      st.started.push(Date.now())
      next.resolve()
    }
    if (st.waiters.length && st.started.length >= config.maxStarts) {
      const due = st.started[0] + config.windowMs - now
      if (due > 0 && !st.wakeTimer) {
        st.wakeTimer = setTimeout(() => {
          st.wakeTimer = null
          pump(key)
        }, due + 1)
      }
    }
  }

  return {
    /** 获得发送许可；调用方必须在 finally 里调 release(key) */
    async acquire(key) {
      const st = stateOf(key)
      const now = Date.now()
      prune(st, now)
      if (st.active < config.maxConcurrent && st.started.length < config.maxStarts) {
        st.active += 1
        st.started.push(now)
        return
      }
      await new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null, done: false }
        waiter.timer = setTimeout(() => {
          if (waiter.done) return
          waiter.done = true
          const i = st.waiters.indexOf(waiter)
          if (i >= 0) st.waiters.splice(i, 1)
          const err = new Error("请求闸门等待超时")
          err.code = "GATE_TIMEOUT"
          reject(err)
        }, config.waitMs)
        st.waiters.push(waiter)
        pump(key, now)
      })
    },
    release(key) {
      const st = stateOf(key)
      st.active = Math.max(0, st.active - 1)
      pump(key)
    },
    pump,
  }
}

export const requestGate = createRequestGate()

/** 同一台设备的桶：优先 guid，没有就退回 openid。 */
export function gateKeyOf(account) {
  return String(account?.guid || account?.openid || "default")
}

/**
 * 过一次闸门再发请求：等不到就抛 code=GATE_TIMEOUT 的错，调用方各自降级。
 * 放行后 fetch 一返回就 release（响应头已经到手，后面收流不占并发名额）。
 */
export async function gatedFetch(key, url, init) {
  const k = String(key || "default")
  await requestGate.acquire(k)
  try {
    return await fetch(url, init)
  } finally {
    requestGate.release(k)
  }
}

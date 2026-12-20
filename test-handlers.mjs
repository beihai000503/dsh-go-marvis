// auth.js 在 import 那一刻就把 $DSH_HOME 算死了，所以临时目录必须在 import 之前定好。
// ESM 的 import 会被提升到最前面执行，所以这里只能动态 import。
// 测试隔离：别让 apply() 动真清单（2026-11-15 加）
process.env.LMV_MANIFEST_READONLY = "1"

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lmv-handlers-'))
process.env.DSH_HOME = home

const { apply, name } = await import('./plugin/lib/index.js')

const registered = { on: {}, panels: {} }

function fakeCtx(withLlm) {
  return {
    inject(deps, cb) {
      if (deps.includes('llm') && !withLlm) return
      if (deps.includes('dshGo')) {
        cb({
          dshGo: {
            on(id, fn) { registered.on[id] = fn },
            panel(id, spec) { registered.panels[id] = spec },
          },
        })
        return
      }
      if (deps.includes('llm')) {
        cb({ llm: { registerAdapter() {}, registerConfigurableProviders() {} } })
      }
    },
  }
}

apply(fakeCtx(false))

const ok = []
const bad = []
function check(label, cond) {
  ;(cond ? ok : bad).push(label)
}

check('注册了 import-code', typeof registered.on['import-code'] === 'function')
check('注册了 quota', typeof registered.on['quota'] === 'function')
check('注册了 fish 面板', typeof registered.panels.fish === 'function' || typeof registered.panels.fish === 'object')

const scope = (clip) => ({ clipboard: clip })
const ev = { surface: 'composer', id: 'import-code', locale: 'zh-CN' }

// ① 剪贴板空
let r = registered.on['import-code'](scope(''), ev)
check('空剪贴板 → toast 里没有授权码', String(r.toast).includes('没有授权码'))

// ② 只有回调 URL，没有 guid → 必须拒
r = registered.on['import-code'](scope('https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=ABC&state=1.5'), ev)
check('回调 URL 缺 guid → 拒绝', String(r.toast).includes('缺设备 guid'))

// ③ 鱼登录 JSON 形态（guid 齐全）→ 应该给出 pending + result（这段不打网络，只看结构）
r = registered.on['import-code'](
  scope('{"kind":"marvis-login","login_type":"QC","code":"ABC123","state":"31.1177","guid":"0123456789abcdef0123456789abcdef"}'),
  ev,
)
check('鱼登录 JSON → 有 pending', r.pending && typeof r.pending.timeoutMs === 'number')
check('鱼登录 JSON → result 是函数', typeof r.result === 'function')

// ④ 裸 code 没有 guid → 也拒
r = registered.on['import-code'](scope('ABCDEFGH12345678'), ev)
check('裸 code 缺 guid → 拒绝', String(r.toast).includes('缺设备 guid'))

// ④-b 新版鱼登录：JSON 里直接带 token（APK 已经换好了）→ 直接收，不再换码
const directJson = JSON.stringify({
  kind: 'marvis-login',
  login_type: 'WX',
  code: '',
  state: '',
  guid: '0123456789abcdef0123456789abcdef',
  openid: 'oAN1i2eAEHcHO3SDZjUFGmXCBh08',
  access_token: 'tk-from-apk-1234567890',
  refresh_token: 'rf-from-apk',
  expires_at: Date.now() + 3600_000,
  nickname: '甲',
})
r = registered.on['import-code'](scope(directJson), ev)
check('带 token 的 JSON → 有 pending', r.pending && typeof r.pending.timeoutMs === 'number')
check('带 token 的 JSON → result 是函数', typeof r.result === 'function')

// ⑤ 视图函数能出结构，两个 locale 都行
const spec = registered.panels.fish
const viewFn = typeof spec === 'function' ? spec : spec.view
const zhView = viewFn({}, { locale: 'zh-CN' })
const enView = viewFn({}, { locale: 'en-US' })
check('zh 视图有 children', Array.isArray(zhView.children) && zhView.children.length > 0)
check('en 视图有 children', Array.isArray(enView.children) && enView.children.length > 0)
const actionIds = (zhView.children.find((c) => c.type === 'actions')?.items ?? []).map((i) => i.action)
check('动作是 refresh/probe/fingerprint/signout', actionIds.join(',') === 'refresh,probe,fingerprint,signout')

// ⑤-b 「鱼·额度」不该再是等 30 秒查一次，而是直接开面板
check('quota 直接开面板', registered.on['quota']().open === 'panel:fish')

// ⑥ switch 动作：没给 openid 不能崩，只回一句提示
const acts = spec.actions ?? {}
check('有 switch 动作', typeof acts.switch === 'function')
r = acts.switch({}, { value: {} })
check('switch 缺 openid → toast 提示', typeof r.toast === 'string' && r.toast !== '')
r = acts.switch({}, { value: { openid: 'f'.repeat(32) } })
check('switch 不存在的号 → toast 提示', String(r.toast).includes('没这个账号'))

// ⑥ 真跑一遍：带 token 的 JSON 应该直接落盘，不去打网络换码
{
  const out = registered.on['import-code'](scope(directJson), ev)
  const eff = await out.result()
  if (process.env.LMV_DEBUG) console.log('eff =', JSON.stringify(eff))
  const authMod = await import('./plugin/lib/marvis/auth.js')
  const acct = authMod.readAccount()
  check('带 token 的 JSON 直接落盘', acct !== null && acct.openid === 'oAN1i2eAEHcHO3SDZjUFGmXCBh08' && acct.accessToken === 'tk-from-apk-1234567890')
  check('带 token 的 JSON 回登录成功', String(eff?.toast ?? '').includes('登录成功'))
  check('存下来的还带 guid', acct !== null && acct.guid === '0123456789abcdef0123456789abcdef')
  authMod.signOut()
}

// ⑦ 新协议：鱼登录把 qimei36 一起带过来 → 导入时落盘，打 user 标记，重启不被自带真值顶掉
{
  const QM = '334d5428308b70a6e4d90ea010001b81a913'
  const fp = await import('./plugin/lib/marvis/fingerprint.js')
  const before = fp.qimei36Info()
  // 包里带不带默认指纹都行：带了就是 bundled，没带就现生成一枚（同样 36 hex）
  check('默认那枚要么包里自带、要么现生成',
    before.source === 'bundled' || before.source === 'generated')

  const json = JSON.stringify({
    kind: 'marvis-login',
    login_type: 'QC',
    guid: '0123456789abcdef0123456789abcdef',
    openid: 'oAN1i2eAEHcHO3SDZjUFGmXCBh08',
    access_token: 'tk-with-qimei',
    refresh_token: 'rf2',
    expires_at: Date.now() + 3600_000,
    nickname: '乙',
    qimei36: QM,
  })
  const out = registered.on['import-code'](scope(json), ev)
  check('带指纹的 JSON → 有 pending', out.pending && typeof out.pending.timeoutMs === 'number')
  await out.result()

  const file = path.join(home, 'marvis-mobile', 'qimei36.txt')
  check('指纹落到 $DSH_HOME/marvis-mobile/qimei36.txt', fs.readFileSync(file, 'utf8') === QM)
  check('sidecar 标成 user', fs.readFileSync(`${file}.generated`, 'utf8').trim() === 'user')
  check('内存缓存跟着换', fp.qimei36() === QM)
  fp.__resetQimeiCache()
  check('重启后仍然是 user 那枚', fp.qimei36Info().source === 'user' && fp.qimei36() === QM)

  // 只有一枚指纹（没账号）→ 只改指纹，别把账号弄坏
  const authMod2 = await import('./plugin/lib/marvis/auth.js')
  const keep = authMod2.readAccount()?.openid ?? ''
  const only = registered.on['import-code'](scope('8914f604f0a008731ca43dd630001c11a917'), ev)
  check('裸指纹 → toast 说记下了', String(only.toast).includes('指纹记下了'))
  check('裸指纹 → 账号没被清', (authMod2.readAccount()?.openid ?? '') === keep)
  check('裸指纹 → 盘上换了新值', fs.readFileSync(file, 'utf8') === '8914f604f0a008731ca43dd630001c11a917')

  // 面板上要能看出现在用的哪枚
  const v = (typeof spec === 'function' ? spec : spec.view)({}, { locale: 'zh-CN' })
  check('面板里有「设备指纹」一行', JSON.stringify(v).includes('设备指纹'))

  // 面板上的「换指纹」只能指路（面板读不到剪贴板：wants 只对 composer.actions 生效）
  const acts2 = spec.actions ?? {}
  const rGuide = acts2.fingerprint({})
  check('面板换指纹 → 指路到胶囊', String(rGuide.toast).includes('鱼·指纹'))

  // 真正换指纹的是「鱼·指纹」这枚胶囊：一直摆着，剪贴板裹着 JSON 也认
  check('注册了 fingerprint 胶囊', typeof registered.on['fingerprint'] === 'function')
  const rEmpty = registered.on['fingerprint'](scope('什么也没有'), ev)
  check('胶囊换指纹：没指纹 → toast 提示', String(rEmpty.toast).includes('没有 36 位'))
  const rOk = registered.on['fingerprint'](
    scope('{"qimei36":"F6A04233CCA01241A3EDBEFCFCFA5856C6C7"}'),
    ev,
  )
  check('胶囊换指纹：从 JSON 里认出来', String(rOk.toast).includes('指纹换成'))
  check('胶囊换指纹：盘上也换了', fs.readFileSync(file, 'utf8') === 'f6a04233cca01241a3edbefcfcfa5856c6c7')
  authMod2.signOut()
}

fs.rmSync(home, { recursive: true, force: true })
console.log(`name = ${name}`)
console.log(`通过 ${ok.length} / 失败 ${bad.length}`)
for (const b of bad) console.log('  FAIL', b)
if (bad.length > 0) process.exit(1)

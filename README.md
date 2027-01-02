<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-zhongling-light.svg">
    <img src="docs/logo-zhongling.svg" alt="钟灵航空工业与软件集团 · 钟灵软件设计局" width="820">
  </picture>
</p>

<h1 align="left">DGM · DSH Go Marvis：新年第一推</h1>

**一条鱼，一部手机。腾讯那条鱼现在在 DSH Go 里开口说话——对话、看图、记忆都能用，电脑不必再开着当代理。**

把腾讯 **Marvis（鱼）** 接进 **DeepSeek Harness（DSH Go）** 的安卓端插件，外加一个只负责「拿凭证」的独立登录 App，和对手机外壳的改动补丁。

`插件 0.9.30` · `DSH Go 2.3.3` · `鱼登录 1.8.3` · 一屏看完的网页版：**https://beihai000503.github.io/dsh-go-marvis/**

装好之后，DSH Go 的模型列表里多一个服务商 `local-marvis`，挑它就能聊。

> 第三方项目，**与腾讯、DeepSeek 均无关联**。要用自己的 Marvis 账号，风险和合规责任自负，具体见 [NOTICE.md](NOTICE.md)。

> **2027-01-02 · 战报：手机自己申指纹，被拦了自己换**  
> 折腾了半个多月的 403 终于落到根上：不是命令，也不是文本桥，是那枚 `qimei36` 一直在借编包机器的。从 **0.9.30** 起插件不「编」也不再等「鱼登录」碰运气捡——它拿账号派生出设备 MAC，向 snowflake 真申请一枚（实测 0.2 秒回）；被风控拦下（`4100404`）会自己换盐再申一枚、重试一次。手机端装上，指纹来源显示 `user`，通。详见 [指纹是怎么来的](#指纹是怎么来的)。

> **2026-12-30 夜 · 战报：突破底层物理学封锁**  
> 上游突然给 `tools` 立了新物理定律：下午还通的工具表，晚上整组发过去就 `403 / 4100406`。没跟它硬碰，插件学会了三级降级——先亮官方工牌，再换 27 张通行证，最后两手一摊纯聊天。手机端 **0.9.25** 已上线；新「关于 DSH Go」页也一起重编进包了。详细战况见 [403 那一串坑](#403-那一串坑)。

## 为什么叫「鱼」？

这里的「鱼」不是鱼缸里的鱼，也不是腾讯的吉祥物，而是**网友对 AI 模型的昵称**。

这个叫法流传最广的源头，是 DeepSeek 那个蓝白色鲸鱼 Logo 的一场识图乌龙：有用户把自家 Logo 发给模型让它辨认，它没认出自己，反倒一本正经地回了句「**蓝色大肥鱼**」。后来网友顺势接力，给这枚圆滚滚的蓝鲸补上鲸鱼娘、女仆装、摸鱼和「吃白饭」的二创形象——「鱼」也就从 DeepSeek 的外号，慢慢成了对各家 AI 模型的泛称（出处可以看这篇[「大肥鱼」来历](https://www.sohu.com/a/1095365137_211762)）。

所以放回这个项目就很好懂了：

- **「腾讯的鱼」＝腾讯家的模型（Marvis）**——把这条鱼接进 DSH Go，在手机上直接用它对话；
- **「鱼的记忆」＝给这只模型补上跨会话的记忆**——不是「鱼只有七秒记忆」的比喻，是 `dsh-fish-memory` 那套能存、能改、能带走的小仓库。

---

## 现在能做什么

- **对话**：手机自己的通道发出去，平时首字大约 2.3 秒；上游过滤 `tools` 时，首次消息会自动降级重试（可能慢一点），后续直接按降级档走（见下面「403 那一串坑」）
- **看图**：主模型能直接吃图；吃不下就退回 `Saved attachments: <路径>` 那条老路，模型自己调 `znvs_look`（ZhaPi Neural Vision System，扎啤神经视觉系统）
- **额度与自检**：「鱼·额度」面板查余额；「上游自检」发一句真话量首字——HTTP 200 就算通，吐了字会报首字耗时和原话，只回信号没吐字会单独注明
- **指纹自申请**：第一次导入账号时，按它自己派生的设备 MAC 向上游真申一枚 `qimei36`（不再借编包机器那枚）；每个号记着自己的，切号跟着换；被 `4100404` 拦下会自己换一枚再试一次
- **鱼的记忆**：抽屉里一枚入口，面板里看 / 改 / 删 / 加，还能把按会话的库并成跨会话一份

---

## 仓库里有什么

| 目录 | 是什么 |
| --- | --- |
| `plugin/` | DSH Go 的 Cordis 插件 `local-marvis`：provider、请求组装、签名、看图、记忆面板、额度与自检 |
| `login-app/` | 独立 APK「鱼登录」：QQ / 微信 官方登录页只能在这里走完，走完把凭证交给插件 |
| `patches/` | 对上游外壳 [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) 的改动（applicationId、桌面名、关于页、设置页、关更新检查），以补丁形式版本化 |
| `tools/` | `repack-apk.py`（把插件与 rootfs 塞进官方 APK）、`build-apk.cmd`（一条龙） |
| `docs/` | GitHub Pages 那两页和字标资源 |
| `test-handlers.mjs` | 假宿主跑一遍胶囊、面板、凭证落盘、指纹优先级（35 项里 31 过 4 挂，4 项是旧断言，见「跑测试」） |
| `test-text-bridge.mjs` | 文本桥：工具目录折叠进前置 user、响应侧还原 `tool_calls`（10 项全过） |

插件与登录 App 之间只通过**剪贴板**传一份 JSON，不共享进程、不共享存储：

```json
{"kind":"marvis-login","login_type":"QC","guid":"…","openid":"…",
 "access_token":"…","refresh_token":"…","expires_at":1730000000000,
 "nickname":"…","qimei36":"…"}
```

---

## 快速上手

### 0. 想直接下载现成的

- [**v2.2.0-lm0.9.30**](../../releases/tag/v2.2.0-lm0.9.30) —— **最新**（DSH Go 2.3.3 + 插件 0.9.30）：在 0.9.26 的 tools 目录代理之上，加了**指纹自申请**（按账号派生设备 MAC 向 snowflake 真申一枚）与 `4100404` **自愈**（被拦了换盐重申、重试一次），切号时指纹跟着号走
- [**v2.2.0-lm0.9.26**](../../releases/tag/v2.2.0-lm0.9.26) —— 上一版：tools 目录代理（上游每轮只让带 2 个工具的限制下，64 个工具照样可用）；指纹还得靠「鱼登录」捡
- [**v2.2.0-lm0.9.25**](../../releases/tag/v2.2.0-lm0.9.25) —— 上一版（三级降级、新版关于页；没有 tools 目录代理）
- [**yulogin-1.8.3**](../../releases/tag/yulogin-1.8.3) —— 独立的「鱼登录」APK；第一次用、还没有 Marvis 凭证时需要它
- [**v2.2.0-lm0.9.19**](../../releases/tag/v2.2.0-lm0.9.19) —— 较早的「鱼的记忆」版（没有 ZNVS、没有 tools 降级，留档用）
- [**v2.2.0-lm0.9.16**](../../releases/tag/v2.2.0-lm0.9.16) —— 更早的 403 收尾版（首字 2.3 秒，没有记忆面板）
- [**v2.1.2-lm0.9.0**](../../releases/tag/v2.1.2-lm0.9.0) —— 2.1.2 原生看图版（插件 0.9.0）
- [**v2.1.2**](../../releases/tag/v2.1.2) —— 2.1.2 指纹接口版（插件 0.8.4）
- [**历史归档**](../../releases/tag/archive-2026-11-12-19) —— 第一版预装包到 2.1.2 之间的成品，考古用

> GitHub 的 Releases 页面默认只显示最近 10 个（要按「Load more」继续翻），所以第一屏全是 2.2.0 系列；上面的旧版本没有删，直链都能打开。`yulogin-1.8.3-zhongling.apk` 除了独立的 `yulogin-1.8.3` Release，也挂到了最新 Release 的 assets 里；官网下载页的「全部版本 / 历史归档」会列出全部 24 个 Release。

> 从 **0.9.30** 起，装好之后导入账号时会**按你这个号现申一枚**指纹，不再沿用编包机器那枚；被 `4100404` 拦了也会自己换一枚再试。手边还有别的值，仍然可以点「鱼·指纹」贴进去。

### 1. 首次使用：登录「鱼登录」，把凭证交给插件

1. 安装上一步的 `yulogin-1.8.3-zhongling.apk`，打开「鱼登录」→ 选 QQ 或微信 → 走腾讯官方登录页 → 成功后它会把一份凭证 JSON（以及能拿到的话，手机侧的 `qimei36`）**复制到剪贴板**。
2. 回到 DSH Go → 输入框上方点 **「鱼·导入凭证」** → 通道变绿就完事。

> 导入的那一刻，插件会拿这个号派生的设备 MAC 去上游**现申一枚指纹**，等它回来才往下走（顶多几秒）；成功的话提示写「· 指纹已申请」，申不到写「（指纹没申到，先按盘上那枚）」——后者是网络或上游接口的问题，不影响先聊起来。

> 从旧版升级/已经导入过凭证的可以跳过这步。不想装现成的，也可以自己从源码编：见 [`login-app/`](login-app)（需要 Android SDK；`./gradlew assembleRelease`，Windows 用 `gradlew.bat`）。

### 2. 选模型

设置 → 模型 → 服务商 `local-marvis`。里面是这些实际显示名：

- `DeepSeek V4.1 Flash（自动）`、`DeepSeek V4.1 Flash（外援）`、`DeepSeek V4.1 Flash（官方）`
- `DeepSeek V4 Flash（火山）`
- `混元 4`、`混元 4 Flash`
- `混元识图`、`Qwen3 识图`（专用识图槽位）

插件的默认模型是 `main-auto`（显示为 `DeepSeek V4.1 Flash（自动）`）。想首字更快，可以在设置里把思考档切到「关闭（不思考）」；额度看「鱼·额度」面板。

### 3. 鱼的记忆（新版已预装）

从 **0.9.19** 起的 Release APK 已经预装了 `dsh-fish-memory`，不用再单独装。装好之后「鱼的记忆」面板就有三个入口：抽屉快捷方式、全部功能页签、设置页 AI 组。

只有自己从官方 APK / 源码打包、又没在打包命令里带上 `MVM_EXTRA_PLUGINS` 时，才需要另外把 `dsh-fish-memory` 打进去——见「自己打包」。

---

## 403 那一串坑

上游的错误码是有区别的，插件把它们翻成人话：

| 上游 | 含义 | 该做什么 |
| --- | --- | --- |
| `4100404` | 风控拦下，**多半是这枚 qimei36 不对/被作废** | 0.9.30 起插件会自己换一枚（换盐重申）并重试一次，报错尾巴上会多一行「〔自愈〕」；还不行再点「鱼·指纹」手动换 |
| `4100406` | 网关「非法请求」：system 犯忌、或上游不认这一轮 `tools` | 0.9.26 起 >2 个工具会压成 1 个 `dsh_tool` 目录代理再发；还报就按「官方前缀 → 安全工具 → 不带 tools」降级；自检看首字 |
| `4100403` | 登录态过期 | 重新登录，再导入凭证 |

随手编的 36 位 hex 一定 `4100404`——上游只认 Beacon 真发出去过的值。

### 指纹是怎么来的

以前这条路是死的：上游只认「Beacon 真发过」的 `qimei36`，而手机端拿不到那个东西——只能靠「鱼登录」从登录页 Cookie 里碰运气捡一枚，捡不到就退回**编包那台机器**的。于是换了手机、换了号，发出的还是同一枚，风控一眼就看出来。

现在插件自己会申：拿账号的 openid 哈希出一枚**单播 MAC**（同一个号永远同一枚，换号就换设备），用桌面 Magpie 插件那套纯 JS 的 qimei 客户端（`lib/marvis/qimei/`，只依赖 `node:crypto`）向 `snowflake.qq.com` 真发一次请求，0.2 秒左右换回一枚 36 位 hex——跟 Beacon 发出的是同一种东西，不是编的。

几条实测出来的规矩，写在这儿省得下次再踩：

- **上游按 MAC 定号**。同一枚 MAC 申请三次，回的都是同一个号；所以「被拦了再申请一次」不会变号，**必须换盐（generation）才有意义**。盐存在 `$DSH_HOME/marvis-mobile/qimei-generations.json`，`gen0/gen1/gen2` 三枚各不相同，不带 `forceNew` 就沿用当前代数。
- **每个号自己带一枚**。导入时申到的记在这个账号名下（`auth.json` 的 `qimei36` 字段），切号跟着换，切回来直接用、不再申请；退出登录清缓存。
- **盘上那枚记着「谁申的」**。旁边的 `qimei36.txt.owner` 存 openid。少了这个记号，新号导入时会把「手上正好有这枚」当成「它已经有指纹」，于是跳过申请——手机就永远自己申不起来。`saveAccount` 现在只认 owner 等于自己 openid 的那枚，对不上就留空去现申。
- **申请失败不拦路**。断网、上游改了接口，都返回空串，照常走盘上兜底，不至于卡在登录这一步。

**`4100406` 的第一层真相**（2026-12-26 拆完）：不是瞬时风控，也不是请求太大。是一层层分档量出来的——只带请求头 + 一句 `ping` 是通的，去掉 tools 还通，去掉 system 就通；再把 system 按空行切段、段内按句切，最后落在系统提示第一句 `You are an AI agent powered by DeepSeek Harness.` 上。整句删掉，首字从二十六秒回到 **2.3 秒**。

当时拆的时候有两条纪律：**探针必须带对照探针**（一句无害的「请简短回答。」也打一次，对照也被拦就说明句子级结论不作数）；**探针别驮 62KB 工具表**（去掉 tools 之后每枚探针才一秒级）。这些二分/定位探针在 0.9.21 已经删掉了——别把诊断探针留在线上链路里，它们一口气连打七八个请求，自己撞自己。

### 2026-12-30：上游改了 `tools` 的「底层物理学」

下午 13:28，同一份带 65 个 DSH 工具的请求还能 200；晚上再发，所有 Marvis 模型槽位一律 `403 / 4100406 非法请求`。自检仍通——它不带 system，也不带 tools。

直连上游逐个点名之后，新规律浮出来：

- 不带 tools：通。带上整个工具表，或者带某个被点名的工具：拒。
- 原样能过的：`apply_patch`、`ask_user_question`、`pwsh`、`read_image`、`web_search`、`web_fetch`、`send_message`、`schedule_*`、`subagent`、`todo_write`、`plugin_manager` 等；
- 会被拒的：`edit`、`read`、`write`、`glob`、`grep`、`session_*`、`memory_*`、`soul_*`、`skill`、`workflow`、`mcp__*`、`connector_*`、`plugin_market`、`remote_*` 等；
- 而且它挑得比想象的细：给 `pwsh` 的描述加个字母能过，给 `ask_user_question` 改一个字母就拒。**这不是插件提示词的问题**——ZNVS 的说明书只是恰好活在这个节骨眼上。

于是 0.9.25 不再拿整张工具表反复撞墙，改走**三级降级**（哪一级通了，这一进程就粘在哪一级）：

1. 把官方 Marvis system 前缀（前 3,350 字）垫到 system 最前面，tools 原样；
2. 只保留上游当前认的 **27 个工具**（手机里实际有的才带：`apply_patch`、`ask_user_question`、`cordis_inspect`、`create_goal`、`cua_run_code`、`get_goal`、`job_*`、`list_agents`、`list_subagent_models`、`load_workspace_dependencies`、`plugin_manager`、`present`、`pwsh`、`read_image`、`schedule_*`、`send_message`、`subagent`、`todo_write`、`update_goal`、`wait_agent`、`web_fetch`、`web_search`）；
3. 干脆把 `tools` 整个摘掉，只发消息——纯聊天保底，至少那句「你好」能有人回。

第一次消息可能要陪它走一遍降级（慢几秒）；之后同一进程里直接按通的那一级发。`read` / `edit` / `write` / `glob` / `grep` 这批被上游点名的工具，在它松口之前不会再出现在请求里——不是插件忘了带，是带上去整轮就没了。

电脑端自己装的 Magpie 插件（`zhuweiyou/magpie-marvis`）也可以照同样思路在它的 `loader.mjs` 里补三级降级（官方前缀 → 安全工具 → 无工具）；那是**本机补丁，不在本仓库里**，插件自动更新时可能被覆盖。手机端的三级降级才是 0.9.25 随包带的。

### 2026-12-31 傍晚：上游把 `tools` 数量限制到 2 个

12-31 白天起，同一个账号实测：单个工具无论叫什么名字都 200，带 2 个工具也 200，带 3 个工具就 `403 / 4100406`；前几天那份 27 个安全工具名单整组发过去也过不了。于是插件一路降级到「不带 tools」，模型手里没有工具，只好把 `<tool_calls>` 当正文写出来——这就是 18:04 那个会话里 `web_fetch` 变成文字、手机端几乎全废的原因。

0.9.26 的解法是**工具目录代理**：只要工具多于 2 个，就压成 1 个代理工具 `dsh_tool` 发给上游，description 里带完整的工具名、说明和参数 schema；模型直接调真实工具名就原样放行，若调 `dsh_tool({name, arguments})`，则由流式解析层还原成真实工具名与参数串。这样 64 个 DSH 工具全部恢复，上游仍只看到 1 个工具。`MARVIS_TOOL_PROXY=0` 可关代理（退回旧安全名单过滤）。本地 Magpie 插件也同步了这一层（本机补丁，不在本仓库）。

---

## 鱼的记忆

记忆本身不是这个插件记的，是 [`dsh-fish-memory`](https://www.npmjs.com/package/dsh-fish-memory) 在记。这里做的是给它开一扇门——**原生面板**。

为什么不是它自带的网页设置页：手机 App 的设置页是 Flutter 画的，插件的网页界面在 App 里没有地方挂。查过客户端挂载链，fish 的客户端声明等的是一个旧式的 `slots` 行 id，这一版运行时里所有客户端行都是 `@deepseek-ai/...` 全限定名，等不到，也就不显示。与其改它的客户端，不如用 App 自己的面板。

面板是三层的：**总览**（记了多少条、几条常驻、最近一条什么时候）→ **一本库的条目** → **单条全文**。单条能改正文、能删（收进 `deleted`，不销毁，手滑还捞得回来）；库页底部能加一条（正文 + 分量两档）。首页有**备份**（整本库连同配置进 `fish-memory-backup/`）和**导出到手机**（`/sdcard/Download/鱼的记忆-<时间>/`，一份合并 JSON 加每本库原文件）。

**跨会话**：fish 默认按会话存，一本库对一间对话，新开一个就是空库。它自己有「按工作区」模式，但切模式不搬记忆。所以面板里有一枚「并成一份」：按正文去重、时间取较早的、id 撞了换新的、来源写进 `source`，并进 `ws_<工作区>.json` 之后再把模式切过去。旧库一本不动，随时能退回去。

**关于删除与恢复**：面板里的删除会把条目收进库 JSON 的 `deleted` 数组（不销毁原文，总览里能看到已删条数）；但当前面板只列 `memories`，**没有「已删」列表和一键恢复入口**，要找回得手动改 JSON。备份和导出到手机（`/sdcard/Download/鱼的记忆-<时间>/`）能整本兜底。

库是纯 JSON，在 `%DSH_HOME%/fish-memory/<库名>.json`，结构 `{ version, purgeEpoch, policy, memories[], deleted[], traces[] }`，条目字段 `{ id, text, at, createdAt, category, importance, emotion, tags, source }`（`importance >= 1` 记成 `stable_profile`，否则 `event`；`at` 是 UTC）。

---

## 插件做了什么

```
plugin/
├── package.json            # 清单：provider、面板、三枚胶囊、抽屉快捷方式、设置项
├── client.js               # 客户端侧补充
├── cordis.patch.yml        # 载入点
└── lib/
    ├── index.js            # 入口：provider 注册、胶囊 handler、面板渲染（鱼 / 记忆）
    ├── provider.js         # 请求组装 / SSE 解析 / 失败分类 / 退避重试 / 发前摘句
    ├── webapi.js           # 额度、用户信息这些普通 HTTP 接口
    ├── selfcheck.js        # 上游自检：发一句真话，量首字，回字才算通
    ├── memory.js           # 「鱼的记忆」面板的服务端半边：读写 fish 的库
    ├── native-images.js    # 图直接当图片发（主模型能吃的时候）
    ├── vision.js           # 看图：交给视觉模型，只把文字拿回来
    ├── vision-bridge.js    # 主模型不吃图时，把图片块换成路径 + 提示词
    ├── pathify.js          # 图 → `Saved attachments: <路径>`（两处共用）
    ├── attachment-path.js  # 附件 → 本机路径（同上，免得各写一套）
    ├── default-model.js    # 记住用户选的模型
    ├── manifest-actions.js # 让「鱼·导入凭证」这枚胶囊能按状态收起
    ├── route.js            # 路由名放一处，免得互相 import 绕成环
    └── marvis/
        ├── consts.js       # 端点、business id、access key
        ├── auth.js         # 凭证读写（$DSH_HOME/marvis-mobile/auth.json, 0600）；每个号记着自己的指纹
        ├── protocol.js     # Ual-Access-* 头
        ├── local-uskey.js  # uskey 票据签名（纯 JS，见 NOTICE.md）
        ├── fingerprint.js  # qimei36 的来路、优先级、落盘、现申（mintQimeiFor）与新一代号
        ├── text-bridge.js  # 有工具时把工具目录折进前置 user，响应侧还原 tool_calls
        ├── qimei/          # 纯 JS qimei 客户端（client/wire/sign/packet/protocol + 配置）
        ├── request-gate.js # 设备级请求闸门：2 并发 / 5 秒 2 发起点
        ├── official-system.js # 官方 Marvis system 前缀（前 3,350 字）
        ├── system-prefix.js   # 把官方前缀垫到自定义 system 最前面
        └── channel.js      # 「通道好不好」的状态机
```

几个设计上的选择，都是踩过坑才定下来的：

- **凭证和指纹分开存，但指纹跟号走**。换账号时整块换上这个号自己那枚；手动换指纹不动账号。
- **指纹的来路与优先级**：环境变量 `MARVIS_QIMEI36` → 用户送进来的值（盘上带 `user` 标记，活得过重启，优先于包内兜底）→ 盘上旧值 → 包内兜底 → 现生成。盘上旧值若来源对不上会标成 `inherited`；盘上是 `generated` 且包内有兜底时，先用包内那枚覆盖掉随机值。**自 0.9.30 起，「手上根本没有」不再是终点——导入账号时会按 openid 现申一枚**（见上一节）。
- **被拦了自己救**。`4100404` 一来就换盐重申一枚、重试一次（只一次，免得反复冲风控），成不成都在报错尾巴上写一行「〔自愈〕」，不让人对着一个 403 猜。
- **403 不当成「你该重新登录」**。只有 401 / `4100403` 是凭证问题；`4100404` 是指纹；`4100406` 是请求内容——混在一起会把用户带到沟里。
- **犯忌的句子在发出去之前就摘掉**，不是等 403 回来再补一次。
- **重试退避按错误分类**：被上游明确拒（403 / `4100406`）不原样重试，直接走三级降级（每次换一份新的请求头/nonce）；其他可重试错误才走 1200 / 3200ms 退避，最多两次。

---

## 自己打包

### 只加载插件源码（开发者自行调试）

插件是纯 JS，没有构建步骤。但 DSH Go 运行时读的是 rootfs 里的 `etc/dsh-app/dsh-web.patch.yml`（每次运行时升级都会被重写），普通用户不建议手改——直接装上面的 Release APK 最省事。

要在自己的运行时里加载插件源码，把 `plugin/` 放到运行时读得到的位置，然后在该文件的 `- insert:` 列表里加上（路径必须是绝对路径；**不是**顶层 `plugins:` 写法）：

```yaml
- insert:
    - id: local-marvis
      name: /绝对路径/local-marvis/lib/index.js
```

改完需要重启运行时；运行时升级后这份文件会被覆盖。DSH Go 官方 APK 里没有预置这条，改不改得动取决于你对 App 私有目录的访问方式，所以「手动装插件」只当调试路径，不是给普通用户的首选。

### 打成预装 APK（需要 Flutter + Android SDK + Python 3.8+）

先在两种基础 APK 里二选一：

1. **官方 DSH Go 2.3.3 APK（没预装插件）**：只把插件塞进 rootfs，外壳界面保持官方原样；不需要 Flutter 源码。（本仓库的 Release 用的是下面第 2 种基础包。）
2. **按 `patches/` 打过补丁并编出来的 `app-arm64-release.apk`**：带钟灵版「关于 DSH Go」页、应用名等外壳定制。先按下面「给外壳打补丁」编出它，再拿它当 `REPACK_APK_IN`。

然后在仓库根目录（Windows cmd 示例；Linux/macOS 用 `export`）：

```bat
set REPACK_APK_IN=E:\AndroidDev\src212\app\build\app\outputs\flutter-apk\app-arm64-release.apk
set REPACK_APK_OUT=dsh-go-local-marvis-arm64.apk
python tools/repack-apk.py
```

产物在 `dist\<REPACK_APK_OUT>`（默认输出目录是仓库下的 `dist`；可用 `MVM_OUT_DIR` 改）；`REPACK_APK_IN` 没设时会找仓库根目录的 `dsh-go-arm64.apk`，所以建议显式指定。`tools/repack-apk.py` 会顺带生成 `rootfs-arm64-v8a.tar.xz`、`repack-info.json` 等文件。

**记忆插件**：0.9.19 起 GitHub Release 里的预装包已经带了 `dsh-fish-memory`，不用额外操作。只有自己从源码/官方 APK 打包时才需要给 `MVM_EXTRA_PLUGINS`（**0.9.19 起支持**，可多条，分号隔开；格式 `id=本地目录=包内入口`，目录名会成为 rootfs 里的挂载名）：

```bat
set MVM_EXTRA_PLUGINS=memory=D:\plugins\dsh-fish-memory=lib/index.js
```

这里的目录要先备好：`npm pack dsh-fish-memory` 后解开 tarball 得到 `package/`，把它改名为 `dsh-fish-memory` 放到 `D:\plugins\` 下即可。

`tools/repack-apk.py` 干的是：流式重打 rootfs tar.xz → 往 `etc/dsh-app/dsh-web.patch.yml` 插插件那几行（路径必须是**绝对**的，少一个开头的 `/` 就 `Cannot find package 'opt'`）→ 塞 `opt/dsh-go/<目录>` → 改 `manifest.json` 与 `etc/dsh-app/runtime.json` 的 `runtimeVersion`（尾巴挂插件指纹，号一变手机就重解 rootfs）→ 重打 APK。`tools/build-apk.cmd` 是把这套流程和 Flutter 构建串起来的一条龙脚本，里面的 JDK/SDK/Flutter 路径要按自己机器改。**只动这几处**，其余字节原样搬。

插件指纹里把「插入的那几行」也算进去了——否则改一行名字而文件没变，手机会判「rootfs 没换」，不重解。

产物是未签名的，装之前要签（用 `--out` 输出到新文件；已存在同名文件时 `apksigner` 会拒绝覆盖，先删或换名）：

```bat
apksigner sign --ks %USERPROFILE%\.android\debug.keystore ^
  --ks-pass pass:android --key-pass pass:android --ks-key-alias androiddebugkey ^
  --out dist\dsh-go-local-marvis-arm64-signed.apk dist\dsh-go-local-marvis-arm64.apk
apksigner verify --print-certs dist\dsh-go-local-marvis-arm64-signed.apk
```

### 给外壳打补丁

`patches/app-2.3.3-local-marvis.patch` 是基于上游 `v2.3.3` 的一份 diff：

```bash
git checkout v2.3.3
git apply /path/to/dsh-go-marvis/patches/app-2.3.3-local-marvis.patch   # 换成你本地路径
flutter pub get
flutter build apk --release --target-platform android-arm64 --dart-define=DSH_UPDATES_OFF=true
```

补丁后的产物在 `app/build/app/outputs/flutter-apk/app-arm64-release.apk`；它会带新版关于页（品牌铭牌、ZNVS 正经版、项目介绍站）和钟灵版设置页。里面有什么、为什么这么改，见 [patches/README.md](patches/README.md)。

### 跑测试

```bash
node test-native-provider.mjs    # 18 过 / 0 挂：适配器协议、图片拒绝回退、错误分类
node test-request-gate.mjs       # 25 过 / 0 挂：闸门、官方前缀兜底、粘性前缀
node test-stream-smooth.mjs      # 11 过 / 0 挂：正文/思考平滑切分
node test-text-bridge.mjs        # 10 过 / 0 挂：工具目录折叠、响应侧还原 tool_calls
node test-handlers.mjs           # 31 过 / 4 挂：4 项是 0.9.x 改造后没跟上的旧断言
```

这些都不需要设备和真实网络（用假宿主和假 fetch）。`test-handlers.mjs` 现在的 4 项已知失败是：空剪贴板 toast、回调 URL 缺 guid、裸 code 缺 guid、动作列表（refresh/probe/fingerprint/signout）——都是旧授权码导入路径留下的断言；其余 31 项通过。

---

## 常见问题

**Q：为什么非要一个单独的登录 App？**
A：QQ / 微信的 OAuth 只能在有 WebView + 系统浏览器回调的 App 里走完；插件跑在 DSH Go 的 Node 侧，没有这个能力。所以拆成「App 拿票 → 剪贴板 → 插件收票」。

**Q：剪贴板导不进去，说「剪贴板是空的」？**
A：Android 13 起只有**当前前台**的应用能读剪贴板，后台轮询被拒时系统还会把整条清掉（投屏、悬浮窗、通知栏都会抢焦点）。把投屏拔了，回到 DSH Go 再点一次。

**Q：设备指纹能不能自动拿到？**
A：**0.9.30 起不用你操心**——导入账号时插件会按这个号派生的设备 MAC 向上游现申一枚（联网、0.2 秒左右），申到就记在这个号名下，重启不用再申。申不到（断网、上游改接口）会照常走盘上兜底，不至于卡住登录。要是手头有更合适的值，仍然可以点「鱼·指纹」贴进去。

**Q：记忆为什么不跟着新对话走？**
A：fish 默认按会话存。面板里点「并成一份」就切到按工作区，新对话也看得见。

**Q：额度查不到 / 面板一直转圈？**
A：点「检查通道」看结论，点「上游自检」发一句真话——HTTP 200 就是通，吐了字会把首字时间和回的原话一起给你；只回信号没吐字也会标出来。

**Q：会不会把我的 token 传出去？**
A：不会。所有请求都发往你自己的账号对应的上游地址；凭证只写在 `$DSH_HOME/marvis-mobile/auth.json`（0600）。仓库里没有任何人的真凭证。

---

## 未来预告：纯聊天版（还没做，纯画饼）

既然上游会盯着 `tools` 做过滤，那就有一条最省心的退路：**做一套干净的纯聊天版**。

思路大概是：

- **独立模式 / 独立模型项**：比如在模型列表里多一个「腾讯的鱼 · 纯聊天」，底层完全不带 `tools` 字段——不注册 `znvs_look`，不带记忆、日程、子代理那些工具，连 `tools: []` 都省掉，干净到只剩 `model`、`messages`、`stream`、`max_tokens`。
- **保留必要的骨架**：账号与凭证、qimei36 指纹、模型与思考档（`thinking_enabled:false` 还首字公道）、流式、请求闸门、403 错误分流都照旧；system 尽量短，最好只留一句最必要的身份说明，把被内容过滤挑刺的面积压到最小。
- **取舍很清楚**：不能读写文件、不能跑命令、不能调 MCP，也不能用 `znvs_look` 看图（除非上游收图）；换来的是上游工具过滤怎么抽风，它都不参与——写作、问答、编程聊天、整理思路照样能用。
- **共存不替代**：完整版留着等上游松口；纯聊天版当「稳定备用通道」，遇到 403 就切过去，至少不会整轮 API 失效。

这一节只是预告，还没写代码；哪天动手，先做最小请求自检，再拿带 system 的短消息和普通长文本各跑几轮，确认不带 tools 时 403 不复发再上界面。

---

## 许可

MIT，见 [LICENSE](LICENSE)（英文原文）；中文译文见 [MIT-zh-CN.md](MIT-zh-CN.md)（仅供理解，歧义以英文原文为准）。本项目原创部分的著作权主体为 **钟灵航空工业与软件集团**（Zhongling Aviation Industry and Software Group）；uskey 算法来自 [MiraiHub](https://github.com/HanHan666666/MiraiHub)（MIT），第三方出处与商标声明见 [NOTICE.md](NOTICE.md)。

---

## 致谢

1. **原版 DSH Go 的作者 [ccch1mneyyy](https://github.com/ccch1mneyyy)**：感谢大佬提供了 DSH Go 这个基础——手机端的外壳、运行时和补丁的起点都是它；没有这块地基，就没有后面的鱼。
2. **一起破解 Marvis 插件的朋友们**：从接口摸索、协议对拍，到踩坑排错、反馈测试，参与的人很多，这里不一一具名——谢谢每一位一起折腾过的同路人。
3. **钟灵（她）本人**：谢谢她给了我们「钟灵」这个名字——从钟灵航空、钟灵软件设计局到后来这一整套「钟灵宇宙」，许多故事都是从这两个字开始的。这里只以「钟灵」相称，郑重道一声谢，仅此而已，别多想。

---

*最后推送到 GitHub：2026-12-30 22:12（Asia/Shanghai，UTC+8）*

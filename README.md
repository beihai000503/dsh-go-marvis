# dsh-go-marvis

把腾讯 **Marvis（鱼）** 接进 **DeepSeek Harness（DSH Go）** 的安卓端插件，外加一个只负责「拿凭证」的独立登录 App，和对手机外壳的改动补丁。

`插件 0.9.25` · `DSH Go 2.3.3` · `鱼登录 1.8.3` · 一屏看完的网页版：**https://beihai000503.github.io/dsh-go-marvis/**

装好之后，DSH Go 里多一个模型供应商 `local-marvis`，可以在它上面跑对话、看图、切号、查额度、记东西——不用开电脑当代理。

> 第三方项目，**与腾讯、DeepSeek 均无关联**。要用自己的 Marvis 账号，风险和合规责任自负，具体见 [NOTICE.md](NOTICE.md)。

> **2026-12-30 夜 · 战报：突破底层物理学封锁**  
> 上游突然给 `tools` 立了新物理定律：下午还通的工具表，晚上整组发过去就 `403 / 4100406`。没跟它硬碰，插件学会了三级降级——先亮官方工牌，再换 27 张通行证，最后两手一摊纯聊天。手机端 **0.9.25** 已上线；新「关于 DSH Go」页也一起重编进包了。详细战况见 [403 那一串坑](#403-那一串坑)。

---

## 现在能做什么

- **对话**：手机自己的通道发出去，平时首字大约 2.3 秒；上游过滤 `tools` 时，首次消息会自动降级重试（可能慢一点），后续直接按降级档走（见下面「403 那一串坑」）
- **看图**：主模型能直接吃图；吃不下就退回 `Saved attachments: <路径>` 那条老路，模型自己调 `znvs_look`（ZhaPi Neural Vision System，扎啤神经视觉系统）
- **额度与自检**：「鱼·额度」面板查余额，「上游自检」发一句真话量首字——回字就是通，没回就是不通
- **指纹管理**：「鱼·指纹」随时换一枚设备指纹，和账号分开存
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
| `test-handlers.mjs` | 假宿主跑一遍胶囊、面板、凭证落盘、指纹优先级（35 项，不需要设备） |

插件与登录 App 之间只通过**剪贴板**传一份 JSON，不共享进程、不共享存储：

```json
{"kind":"marvis-login","login_type":"QC","guid":"…","openid":"…",
 "access_token":"…","refresh_token":"…","expires_at":1730000000000,
 "nickname":"…","qimei36":"…"}
```

---

## 快速上手

### 0. 想直接下载现成的

- [**v2.2.0-lm0.9.19**](../../releases/tag/v2.2.0-lm0.9.19) —— 最新（DSH Go 2.3.3 + 插件 0.9.19），带「鱼的记忆」面板
- [**v2.2.0-lm0.9.16**](../../releases/tag/v2.2.0-lm0.9.16) —— 403 收尾那版（首字 2.3 秒），没有记忆面板
- [**历史归档**](../../releases/tag/archive-2026-11-12-19) —— 第一版预装包到 2.1.2 之间的成品，考古用

> 下载版里的 `qimei36` 是**编包那台机器**的指纹，不是你的。被 `4100404` 拦了就点「鱼·指纹」换一枚。

### 1. 或者自己把插件放进手机

- **手动装插件**（最快，官方 DSH Go 就能用）：把 `plugin/` 整个目录拷到手机，在 DSH Go 的 `cordis.patch.yml` 里加一条
- **打成预装 APK**：见「自己打包」

### 2. 编并装「鱼登录」，拿凭证

```bash
cd login-app
cp local.properties.example local.properties   # 填你的 SDK 路径
./gradlew assembleRelease                       # → app/build/outputs/apk/release/
```

打开「鱼登录」→ 选 QQ 或微信 → 走官方登录页 → 成功后**自动把凭证复制到剪贴板**。

### 3. 导进插件

回到 DSH Go → 输入框上方点 **「鱼·导入凭证」** → 通道变绿就完事。

### 4. 选模型

设置 → 模型 → `local-marvis` 下的 `Marvis` 系列。额度看「鱼·额度」面板。

### 5. 想要记忆，就再装一个

```bash
npm pack dsh-fish-memory            # 或者直接下 tarball
tar xzf dsh-fish-memory-*.tgz       # 得到 package/
# 拷到手机，然后在 MVM_EXTRA_PLUGINS 里带上它（见「自己打包」）
```

装好之后「鱼的记忆」面板就有了：抽屉快捷方式、全部功能页签、设置页 AI 组，三个入口。

---

## 403 那一串坑

上游的错误码是有区别的，插件把它们翻成人话：

| 上游 | 含义 | 该做什么 |
| --- | --- | --- |
| `4100404` | 风控拦下，**多半是这枚 qimei36 不对/被作废** | 「鱼登录」里换一枚 → 点「鱼·指纹」收下 |
| `4100406` | 网关「非法请求」：system 犯忌、或上游不认这一轮 `tools` | 插件先摘犯忌句，再按「官方前缀 → 安全工具 → 不带 tools」三级降级，能通就粘住；还报就点「上游自检」看首字 |
| `4100403` | 登录态过期 | 重新登录，再导入凭证 |

随手编的 36 位 hex 一定 `4100404`——上游只认 Beacon 真发出去过的值。

**`4100406` 的真相**（2026-12-26 拆完）：不是瞬时风控，也不是 tools 太多或请求太大。是一层层分档量出来的——只带请求头 + 一句 `ping` 是通的，去掉 tools 还通，去掉 system 就通；再把 system 按空行切段、段内按句切，最后落在系统提示第一句 `You are an AI agent powered by DeepSeek Harness.` 上。整句删掉，首字从二十六秒回到 **2.3 秒**。

拆的时候有两个纪律，写进代码里了：**探针必须带对照探针**（一句无害的「请简短回答。」也打一次，对照也被拦就说明句子级结论不作数）；**探针别驮 62KB 工具表**（去掉 tools 之后每枚探针才一秒级）。

### 2026-12-30：上游改了 `tools` 的「底层物理学」

下午 13:28，同一份带 65 个 DSH 工具的请求还能 200；晚上再发，所有 Marvis 模型槽位一律 `403 / 4100406 非法请求`。自检仍通——它不带 system，也不带 tools。

直连上游逐个点名之后，新规律浮出来：

- 不带 tools：通。带上整个工具表，或者带某个被点名的工具：拒。
- 原样能过的：`apply_patch`、`ask_user_question`、`pwsh`、`read_image`、`web_search`、`web_fetch`、`send_message`、`schedule_*`、`subagent`、`todo_write`、`plugin_manager` 等；
- 会被拒的：`edit`、`read`、`write`、`glob`、`grep`、`session_*`、`memory_*`、`soul_*`、`skill`、`workflow`、`mcp__*`、`connector_*`、`plugin_market`、`remote_*` 等；
- 而且它挑得比想象的细：给 `pwsh` 的描述加个字母能过，给 `ask_user_question` 改一个字母就拒。**这不是插件提示词的问题**——ZNVS 的说明书只是恰好活在这个节骨眼上。

于是 0.9.25 不再拿整张工具表反复撞墙，改走**三级降级**（哪一级通了，这一进程就粘在哪一级）：

1. 把官方 Marvis system 前缀（前 3,350 字）垫到 system 最前面，tools 原样；
2. 只保留上游当前认的 **27 个工具**（`apply_patch`、`ask_user_question`、`cordis_inspect`、`create_goal`、`cua_run_code`、`get_goal`、`job_*`、`list_agents`、`list_subagent_models`、`load_workspace_dependencies`、`plugin_manager`、`present`、`pwsh`、`read_image`、`schedule_*`、`send_message`、`subagent`、`todo_write`、`update_goal`、`wait_agent`、`web_fetch`、`web_search`）；
3. 干脆把 `tools` 整个摘掉，只发消息——纯聊天保底，至少那句「你好」能有人回。

第一次消息可能要陪它走一遍降级（慢几秒）；之后同一进程里直接按通的那一级发。`read` / `edit` / `write` / `glob` / `grep` 这批被上游点名的工具，在它松口之前不会再出现在请求里——不是插件忘了带，是带上去整轮就没了。

电脑端 Magpie 插件（`zhuweiyou/magpie-marvis`）也照同样的思路补了本机补丁：403 时官方前缀 → 安全工具 → 无工具。

---

## 鱼的记忆

记忆本身不是这个插件记的，是 [`dsh-fish-memory`](https://www.npmjs.com/package/dsh-fish-memory) 在记。这里做的是给它开一扇门——**原生面板**。

为什么不是它自带的网页设置页：手机 App 的设置页是 Flutter 画的，插件的网页界面在 App 里没有地方挂。查过客户端挂载链，fish 的客户端声明等的是一个旧式的 `slots` 行 id，这一版运行时里所有客户端行都是 `@deepseek-ai/...` 全限定名，等不到，也就不显示。与其改它的客户端，不如用 App 自己的面板。

面板是三层的：**总览**（记了多少条、几条常驻、最近一条什么时候）→ **一本库的条目** → **单条全文**。单条能改正文、能删（收进 `deleted`，不销毁，手滑还捞得回来）；库页底部能加一条（正文 + 分量两档）。首页有**备份**（整本库连同配置进 `fish-memory-backup/`）和**导出到手机**（`/sdcard/Download/鱼的记忆-<时间>/`，一份合并 JSON 加每本库原文件）。

**跨会话**：fish 默认按会话存，一本库对一间对话，新开一个就是空库。它自己有「按工作区」模式，但切模式不搬记忆。所以面板里有一枚「并成一份」：按正文去重、时间取较早的、id 撞了换新的、来源写进 `source`，并进 `ws_<工作区>.json` 之后再把模式切过去。旧库一本不动，随时能退回去。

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
        ├── auth.js         # 凭证读写（$DSH_HOME/marvis-mobile/auth.json, 0600）
        ├── protocol.js     # Ual-Access-* 头
        ├── local-uskey.js  # uskey 票据签名（纯 JS，见 NOTICE.md）
        ├── fingerprint.js  # qimei36 的四条来路 + 落盘
        └── channel.js      # 「通道好不好」的状态机
```

几个设计上的选择，都是踩过坑才定下来的：

- **凭证和指纹分开存**。换账号不换设备指纹；换指纹不动账号。
- **指纹四条来路，优先级明确**：环境变量 → 用户送进来的（打 `user` 标记，活得过重启）→ 包内兜底 → 盘上旧值 → 现生成。
- **403 不当成「你该重新登录」**。只有 401 / `4100403` 是凭证问题；`4100404` 是指纹；`4100406` 是请求内容——混在一起会把用户带到沟里。
- **犯忌的句子在发出去之前就摘掉**，不是等 403 回来再补一次。
- **重试退避按错误分类**：被上游明确拒（403）只留一次 600ms 的补充尝试，别的错误才走 1200 / 3200。

---

## 自己打包

### 只打包插件（任何机器）

插件是纯 JS，没有构建步骤。拷到手机，在 DSH Go 的 `cordis.patch.yml` 里加：

```yaml
plugins:
  - id: local-marvis
    name: /绝对路径/local-marvis/lib/index.js
```

### 打成预装 APK（需要 Flutter + Android SDK）

```bash
# 1. 拿一份官方 DSH Go APK（不带插件的原版）
# 2. 拿一份 DSH Go 源码（要 app/ 和 runtime/ 两个目录），按 patches/ 打上定制
# 3. 跑：
cd dsh-go-marvis
set REPACK_APK_IN=D:\download\dsh-go-arm64.apk
set REPACK_APK_OUT=dsh-go-local-marvis-arm64.apk
python tools/repack-apk.py
```

想连记忆插件一起打进去，再给一个变量（**0.9.19 起支持**，可多条，分号隔开）：

```bash
set MVM_EXTRA_PLUGINS=memory=D:\plugins\dsh-fish-memory=lib/index.js
```

`tools/repack-apk.py` 干的是：流式重打 rootfs tar.xz → 往 `etc/dsh-app/dsh-web.patch.yml` 插插件那几行（路径必须是**绝对**的，少一个开头的 `/` 就 `Cannot find package 'opt'`）→ 塞 `opt/dsh-go/<目录>` → 改 `manifest.json` 与 `etc/dsh-app/runtime.json` 的 `runtimeVersion`（尾巴挂插件指纹，号一变手机就重解 rootfs）→ 重打 APK。**只动这几处**，其余字节原样搬。

插件指纹里把「插入的那几行」也算进去了——否则改一行名字而文件没变，手机会判「rootfs 没换」，不重解。

产物是未签名的，装之前要签：

```bash
apksigner sign --ks %USERPROFILE%\.android\debug.keystore \
  --ks-pass pass:android --key-pass pass:android --ks-key-alias androiddebugkey <apk>
```

### 给外壳打补丁

`patches/app-2.3.3-local-marvis.patch` 是基于上游 `v2.3.3` 的一份 diff：

```bash
git checkout v2.3.3
git apply patches/app-2.3.3-local-marvis.patch
flutter pub get
flutter build apk --release --target-platform android-arm64 --dart-define=DSH_UPDATES_OFF=true
```

里面有什么、为什么这么改，见 [patches/README.md](patches/README.md)。

### 跑测试

```bash
node test-handlers.mjs
```

不需要设备、不联网：用假宿主把胶囊、面板、凭证落盘、指纹优先级全跑一遍（35 项）。

---

## 常见问题

**Q：为什么非要一个单独的登录 App？**
A：QQ / 微信的 OAuth 只能在有 WebView + 系统浏览器回调的 App 里走完；插件跑在 DSH Go 的 Node 侧，没有这个能力。所以拆成「App 拿票 → 剪贴板 → 插件收票」。

**Q：剪贴板导不进去，说「剪贴板是空的」？**
A：Android 13 起只有**当前前台**的应用能读剪贴板，后台轮询被拒时系统还会把整条清掉（投屏、悬浮窗、通知栏都会抢焦点）。把投屏拔了，回到 DSH Go 再点一次。

**Q：设备指纹能不能自动拿到？**
A：能试。登录页会跑腾讯自己的 beacon，有时会在 `.qq.com` 下留一枚 `qimei36`；翻不到就从你电脑上的 Marvis 客户端那边取一枚。实在没有也有包内兜底，只是那枚是编包机器的。

**Q：记忆为什么不跟着新对话走？**
A：fish 默认按会话存。面板里点「并成一份」就切到按工作区，新对话也看得见。

**Q：额度查不到 / 面板一直转圈？**
A：点「检查通道」看结论，点「上游自检」发一句真话——回字就是通，首字时间也一起给你。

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

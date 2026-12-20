# dsh-go-marvis

把腾讯 **Marvis（鱼）** 接进 **DeepSeek Harness（DSH Go）** 的安卓端插件，外加一个只负责「拿凭证」的独立登录 App。

> 不想读长文？有个一屏看完的网页版：**https://beihai000503.github.io/dsh-go-marvis/**

装好之后，DSH Go 里多一个模型供应商 `local-marvis`，可以在它上面跑对话、看图、切号、查额度——不用开电脑当代理。

> 第三方项目，**与腾讯、DeepSeek 均无关联**。要用自己的 Marvis 账号，风险和合规责任自负，具体见 [NOTICE.md](NOTICE.md)。

---

## 它由两块组成

| 目录 | 是什么 | 为什么要单独一块 |
| --- | --- | --- |
| `plugin/` | DSH Go 的 Cordis 插件 `local-marvis` | 真正干活的部分：注册 provider、组请求、签名、看图、管账号 |
| `login-app/` | 独立 APK「鱼登录」 | 拿 token 要走 QQ / 微信官方登录页，这活只能在 App 里干；干完把凭证交给插件 |

两块之间只通过**剪贴板**传一份 JSON，不共享进程、不共享存储：

```json
{"kind":"marvis-login","login_type":"QC","guid":"…","openid":"…",
 "access_token":"…","refresh_token":"…","expires_at":1730000000000,
 "nickname":"…","qimei36":"…"}
```

---

## 快速上手

### 0. 想直接下载现成的

- [**v2.1.2-lm0.9.0**](../../releases/tag/v2.1.2-lm0.9.0) —— 最新一份，DSH Go 2.1.2 + 插件 0.9.0（图片直传主模型），另附「鱼登录」1.8.1
- [**v2.1.2**](../../releases/tag/v2.1.2) —— 上一份，插件 0.8.4 那版，还留着
- [**历史构建归档**](../../releases/tag/archive-2026-11-12-19) —— 从第一版预装包到 2.1.2 之间所有成品，考古用

> 下载版里的 `qimei36` 是**编包那台机器**的指纹，不是你自己的。
> 它能不能用全看运气；被 `4100404` 拦了就点「鱼·指纹」换一枚（下面有讲）。

### 1. 或者自己把插件放进手机

两条路，任选：

- **手动安装插件**（最快，官方 DSH Go 就能用）：把 `plugin/` 整个目录拷到手机，
  在 DSH Go 的 `cordis.patch.yml` 里加一条（见下面「手动安装插件」）。
- **打成预装 APK**：按「打成预装 APK」那一节编一份，装上去就有插件。

「鱼登录」也可以自己编，`login-app/` 是完整的 Android 工程。

### 2. 编并装「鱼登录」，拿凭证

```bash
cd login-app
cp local.properties.example local.properties   # 填你的 SDK 路径
./gradlew assembleRelease                       # → app/build/outputs/apk/release/
```

打开「鱼登录」→ 选 QQ 或微信 → 走官方登录页 → 登录成功它会**自动把凭证复制到剪贴板**。

首次使用先看一眼卡片上的两样东西：

- **账号**：昵称、openid 后四位、有效期
- **设备指纹 qimei36**：36 位十六进制。**没有也能用**（插件里有兜底），
  但被上游拦的时候就得靠它换一枚——见下面「403 怎么办」

### 3. 导进插件

回到 DSH Go → 输入框上方点 **「鱼·导入凭证」** → 通道变绿就完事了。
之后输入框上方还会有一枚 **「鱼·指纹」**，专门用来单独换设备指纹。

### 4. 选模型

DSH 设置 → 模型 → 选 `local-marvis` 下的模型（`Marvis` 系列）。额度看 **「鱼·额度」** 面板。

---

## 403 怎么办（最常见的一个坑）

上游的错误码是有区别的，插件会把它们翻成人话：

| 上游 | 含义 | 该做什么 |
| --- | --- | --- |
| `4100404` | 风控拦下，**多半是这枚 qimei36 不对/被作废** | 「鱼登录」里换一枚指纹 → 点「鱼·指纹」收下 |
| `4100406` | 网关「非法请求」，通常是瞬时的 | 等一两秒重试；插件自己会退避重试两次 |
| `4100403` | 登录态过期 | 重新登录一次，再导入凭证 |

随手编的 36 位 hex 一定是 `4100404`——上游只认 Beacon 真的发出去过的值。

---

## 插件做了什么

```
plugin/
├── package.json            # 清单：provider、面板、三枚胶囊
├── client.js               # 面板 UI（DSH Go 客户端侧）
├── cordis.patch.yml        # 载入点
└── lib/
    ├── index.js            # 插件入口：provider 注册、胶囊 handler、面板渲染
    ├── provider.js         # 请求组装 / SSE 解析 / 失败分类 / 退避重试
    ├── webapi.js           # 额度、用户信息这些普通 HTTP 接口
    ├── vision.js           # 看图：把图交给视觉模型，只把文字拿回来
    ├── vision-bridge.js    # 主模型不吃图时，把图片块换成路径 + 提示词
    ├── default-model.js    # 记住用户选的模型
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
- **指纹四条来路，优先级明确**：环境变量 → 用户送进来的（打 `user` 标记）→ 包内兜底 →
  盘上旧值 → 现生成。用户送的那枚**活得过重启**，这点早先版本是错的。
- **403 不当成「你该重新登录」**。只有 401/4100403 才是凭证问题；
  4100404 是设备指纹问题；4100406 是瞬时风控。混在一起会把用户带到沟里。
- **系统提示里那句「powered by DeepSeek Harness」会被上游拦**（4100406），
  发出去之前换成等价说法，语义不变。

---

## 自己打包

### 只打包插件（任何机器）

插件是纯 JS，没有构建步骤。把它拷到手机，在 DSH Go 的 `cordis.patch.yml` 里加：

```yaml
plugins:
  - id: local-marvis
    name: /绝对路径/local-marvis/lib/index.js
```

### 打成预装 APK（需要 Flutter + Android SDK）

```bash
# 1. 拿一份官方 DSH Go APK（不带插件的原版）
# 2. 拿一份 DSH Go 源码（要 app/ 和 runtime/ 两个目录）
# 3. 三件事一起跑：
set MVM_APK_IN=D:\download\dsh-go-arm64.apk
set MVM_SRC=D:\code\dsh-go
set MVM_OUT=%CD%\dist
tools\build-apk.cmd
```

`tools/repack-apk.py` 干的是：流式重打 rootfs tar.xz → 往
`etc/dsh-app/dsh-web.patch.yml` 插一行插件 → 塞 `opt/dsh-go/local-marvis/**`
→ 改 `manifest.json` 的 `runtimeVersion`（尾巴挂插件内容指纹，号一变手机就重解 rootfs）
→ 重打 APK。**只动这几处**，其余字节原样搬。

### 编「鱼登录」

```bash
cd login-app
cp local.properties.example local.properties   # 填你的 SDK 路径
./gradlew assembleRelease
```

产物 `app/build/outputs/apk/release/app-release.apk`。默认用仓库里的 debug 签名，
要发版自己生成一个：

```bash
keytool -genkeypair -v -keystore my.jks -keyalg RSA -keysize 2048 \
        -validity 10000 -alias marvis
```

### 跑测试

```bash
node test-handlers.mjs
```

不需要设备、不联网：用一个假宿主把胶囊、面板、凭证落盘、指纹优先级全跑一遍
（现在 35 项）。

---

## 常见问题

**Q：为什么非要一个单独的登录 App？**
A：QQ / 微信的 OAuth 只能在有 WebView + 系统浏览器回调的 App 里走完；插件跑在 DSH Go 的
Node 侧，没有这个能力。所以拆成「App 拿票 → 剪贴板 → 插件收票」。

**Q：设备指纹能不能自动拿到？**
A：能试。登录页会跑腾讯自己的 beacon，有时会在 `.qq.com` 下留一枚 `qimei36`，
「鱼登录」的「自动找」就是去翻这个。翻不到就得从你计算机上的 Marvis 客户端那边取一枚。

**Q：额度查不到 / 面板一直转圈？**
A：点面板上的「检查通道」。它会拿一次真实的最小请求判断，比看错误码快。

**Q：会不会把我的 token 传出去？**
A：不会。所有请求都发往你自己的账号对应的上游地址；凭证只写在
`$DSH_HOME/marvis-mobile/auth.json`（0600）。仓库里没有任何人的真凭证。

---

## 许可

MIT，见 [LICENSE](LICENSE)。uskey 算法来自 [MiraiHub](https://github.com/HanHan666666/MiraiHub)（MIT），
出处与商标声明见 [NOTICE.md](NOTICE.md)。

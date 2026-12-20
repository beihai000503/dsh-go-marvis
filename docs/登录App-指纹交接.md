# 登录 App 与插件之间的指纹交接

2026-12-20 的改动记录。讲清楚「为什么新协议要多一枚设备指纹」和「两边的接口怎么对上」。

## 为什么要做

打模型网关要两样东西：

- **账号**：`openid` + `access_token` + `guid`
- **设备指纹**：`qimei36`（36 位 hex，进 `Ual-Access-MarvisExt`）

指纹只认「Beacon 真的发出去过」的值：随手编 36 个 hex，第一次请求就是

```
HTTP 403 {"code":4100404,"msg":"客户端通用错误:请求被风控拦截"}
```

换成真值立刻 200。手机上拿不到客户端的本机数据，所以插件原先只能把一枚真值硬塞进包里
（`plugin/lib/marvis/qimei36.default.txt`）——能用，但那枚一旦被上游作废，手机上没有任何
办法换。这一版把那条路打通。

## 改了什么

### 登录 App（versionCode 8 / 1.7.0）

- 新增「设备指纹」卡：现在这枚（或「还没填」）、三条来路
  - **存下**：贴 36 位（大小写都行，JSON / Cookie 串 / 纯值三种外壳都认）
  - **从剪贴板取**：省得在手机上敲 36 个字符
  - **自动找**：去登录页 Cookie 里翻 `qimei36`（qq.com / ptlogin2 / graph.qq.com /
    open.weixin.qq.com / yybadaccess），捡到就收
  - **清掉**：回到「没有」，插件继续用包里自带那份
- 凭证 JSON 多一格 `"qimei36"`（没有就不写；老插件读到多余字段不受影响）
- 登录成功、手上还没有指纹时，顺手捡一次（捡不到不勉强）
- `AccountStore` 存指纹 + 来源（pasted / auto）/ 收下时间；**清账号不清指纹**

### 插件（0.8.4）

- `fingerprint.js`
  - 新增 `setQimei36(value)`：只收 36 hex，写盘时 sidecar 标 `user`
  - `qimei36()` 优先级：`MARVIS_QIMEI36` → user 标记的文件 → 包内兜底 → 盘上旧值 → 现生成
    （旧版是「包内兜底永远赢」，外部送进来的值活不过一次重启）
  - 新增 `qimei36Info()`：值 + 来路（env / user / bundled / generated / disk）
- `index.js`
  - `parseClipboard` 认 JSON 里的 `qimei36`，也认**裸 36 hex**（只换指纹、不动账号）
  - 导入凭证时先落指纹再落账号（账号那次失败，指纹也该留下）
  - 新胶囊 **「鱼·指纹」**（`composer.actions` id `fingerprint`）：一直摆着、不跟通道状态走
  - 面板多一行「设备指纹 xxxxxx…xxxx · 来路」
- `provider.js`
  - 单独认出 `4100404`：不是「等一会再试」，而是指纹不对 → `markBad` → 「鱼·导入凭证」露回来

## 为什么面板上的「换指纹」只能指路

`wants: ["clipboard"]` 只对 `composer.actions` / `composer.tools` 生效，面板拿到的 `scope`
里没有剪贴板。所以真正的换法只有一处：输入框上方那枚「鱼·指纹」胶囊。

## 怎么验

```bash
node test-handlers.mjs    # 35 项：指纹落盘、重启不被兜底顶掉、裸指纹不动账号、胶囊换指纹
```

手机上：

```bash
adb install -r yulogin.apk
# 打开「鱼登录」→ 设备指纹卡 → 贴一枚 / 从剪贴板取 → 复制凭证
# 回 DSH Go → 点「鱼·指纹」→ toast「指纹换成 xxxxxx…xxxx」
# 再点「鱼·额度」看通道
```

## 还没做

- 「自动找」只在登录页真的留下 `qimei36` 时才有结果；没留下就得从电脑端取一枚过来。
- 桌面端插件走 beacon shim 自己出指纹，跟手机这条不是一条路，没有同步改动。

# 第三方来源与声明

## 本项目版权

本项目（`dsh-go-marvis`）原创部分的著作权归 **钟灵航空工业与软件集团** 所有，
依根目录 [`LICENSE`](LICENSE)（MIT）授权；第三方部分的版权仍归各自作者所有，
尤其如下方的 uskey 算法声明。中文译文见 [`MIT-zh-CN.md`](MIT-zh-CN.md)，仅供理解，
如与英文原文有歧义，以 [`LICENSE`](LICENSE) 为准。

## uskey 签名算法

`plugin/lib/marvis/local-uskey.js` 是 Marvis `uskey` 票据的纯 JS 实现，
算法来自 **[MiraiHub](https://github.com/HanHan666666/MiraiHub)**（MIT，
Copyright (c) 2026 HanHan666666）。本仓这一份与上游 `uskey_local.mint_uskey()`
逐字节对拍过（同一组输入输出 504 字符完全相同），改动只在于去掉 Python 依赖、
换成 `node:crypto`、并把结果按账号缓存。

MIT 许可原文见仓库根目录 `LICENSE`；上游版权声明见上。

## 名称与商标

- **Marvis**、**腾讯**、**QQ**、**微信** 等名称与标识归腾讯及其关联公司所有。
- **DeepSeek Harness（DSH）**、**DeepSeek** 归其各自权利人所有。
- 本项目是第三方作品，**与上述公司均无关联**，也没有得到它们的授权或背书。

本仓不含任何腾讯的二进制文件、字体、图标或私有数据；`login-app` 只用系统
WebView 打开官方登录页，`plugin` 只与本机/本账号自己的接口通信。

## 不含的内容

- 任何人的账号凭证（`auth.json`）、真实设备指纹（`qimei36.txt`）、
  `ACCESS_KEY` 之外的私钥材料，都不在仓库里。
- 仓库里出现的 `qimei36.default.txt.example` 是**占位格式示例**，不是可用的真值。

## 关于 Releases 里的 APK

源码里没有真指纹，但 **Releases 里的安装包里有** —— 那些包是编包那台机器打出来的，
rootfs 里带着它的 `qimei36`。这不是泄漏别人的数据（就是作者自己的设备），但请知道两件事：

- 它不一定还能用。被 `4100404` 拦的时候，点「鱼·指纹」换一枚就行。
- 想干净，就自己按 README 编一份，`plugin/lib/marvis/qimei36.default.txt` 留空即可，
  运行时现生成，再在手机上换。

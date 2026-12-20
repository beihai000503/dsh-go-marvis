# 第三方来源与声明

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

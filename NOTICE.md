# 来源与改动

codex-Wechat 是面向个人 Windows 用户的独立分享版本，不代表上游官方发布。

## SteerWX / ClawBridge

代码基础为 [samzhou1972/steerwx](https://github.com/samzhou1972/steerwx)，参考快照 `dec13a103fb73f7bef85f868d6666f5b0da3527f`。保留上游的 ClawBridge / SteerWX MIT 版权声明及兼容模块名。

本版本增加持久任务队列、明确会话续接、只读提案与一次性审批、文件隔离／回传、Windows 子进程管理及新手安装工具。使用干净的发布历史，不包含个人部署过程中的提交和运行记录。

## dsh-wechat

[zgat/dsh-wechat](https://github.com/zgat/dsh-wechat)，参考快照 `e6528539643f9e6959d4fd94d5d75d2f339298f0`。主要参考 `lib/ilink/api.js`、`media.js`、`crypto.js` 中的 API 字段、CDN 传输与 AES 封装设计。本仓库的 Python 传输实现位于 `src/steerwx/channels/media.py`，没有捆绑其完整 JavaScript 运行时。

其参考实现采用 MIT 许可，版权为 Copyright (c) 2026 zgat；本仓库 LICENSE 同时保留该署名及 MIT 全文。

## 依赖

Python 依赖由 pyproject.toml 声明，安装时从包索引获取，许可证归各依赖项目所有。仓库不分发 Python、Codex CLI、浏览器、微信或任何账号登录数据。Codex CLI 需用户自行从官方渠道安装和认证。

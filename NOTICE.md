# 来源、许可与本地改动

codex-Wechat 是独立社区项目，不代表上游官方发布，也不是官方 Codex 插件市场产品。以下来源及许可证应随分发保留。

## dsh-wechat：0.7 插件来源

仓库：[zgat/dsh-wechat](https://github.com/zgat/dsh-wechat)。随仓库提供的源码基于完整提交 `e6528539643f9e6959d4fd94d5d75d2f339298f0`，对应上游包版本 0.3.15，位于 [plugin/vendor/dsh-wechat](plugin/vendor/dsh-wechat)。

0.7 保留并加载该 JavaScript 插件的频道、会话、交互、工具与媒体代码，通过新增 Codex 宿主适配服务。宿主、网页、MCP、只读桌面目录和 Windows 管理脚本位于 `plugin/`。兼容修复与有意调整见 [UPSTREAM_PATCHES.md](plugin/UPSTREAM_PATCHES.md)，包括频道提示、附件来源元数据、中文管理语句、明确审批、Windows 兼容、配置热更新、跟随恢复、文件发送目标和摘要核对等。这些是本地修改，不表示上游背书。

上游采用 MIT 许可，版权 **Copyright (c) 2026 zgat**。完整许可与原始署名保留在 [上游 LICENSE](plugin/vendor/dsh-wechat/LICENSE)；根目录 [LICENSE](LICENSE) 亦保留相关署名。复制和再分发须保留许可要求的版权与许可文本。

## SteerWX / ClawBridge：0.5 兼容代码来源

Python 路线基础为 [samzhou1972/steerwx](https://github.com/samzhou1972/steerwx)，参考完整提交 `dec13a103fb73f7bef85f868d6666f5b0da3527f`。保留 ClawBridge / SteerWX 的 MIT 版权声明、兼容模块名及相关实现。

0.5 增加持久任务队列、会话续接、冻结提案与明确审批、附件隔离／回传、命令审批、Windows 进程管理与安装工具。其 Python 媒体实现 `src/steerwx/channels/media.py` 参考上述 dsh-wechat 提交中的 API、CDN、AES 设计。

Python 包和 wheel 保留 0.5.0；0.7 Node 宿主的版本由 [plugin/package.json](plugin/package.json) 声明。两者不是同一安装入口或审批实现。

## 依赖与未分发内容

Node 依赖由 `plugin/package.json` 与锁文件声明，Python 兼容依赖由 `pyproject.toml` 声明，各依赖许可归其项目所有。仓库不分发 Node.js、Python、Codex CLI、微信、浏览器、个人配置或登录数据。

Codex CLI 由用户自行安装和认证。独立模式使用相同 CLI 或恢复相同持久线程，不表示与官方桌面共享运行后端。0.7 的桌面共享模式另有启动转发、原生状态同步和恢复流程，见 [说明](docs/desktop-shared.md)；没有修改或分发官方桌面程序。

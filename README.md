# codex-Wechat 0.6

**用微信与本机网页操作同一个 Codex 宿主：持续对话、查看进度、回答问题、核对审批、收发文件。**

0.6 使用 Node.js 宿主连接 Codex 原生 `app-server`，加载仓库内的 dsh-wechat 插件。普通需求进入 Codex 回合，模型可以调用微信工具发送文件、报告进度或提问，不再先转换成 0.5 的固定“分析／修改／执行”任务。

```text
微信 ClawBot / iLink ── dsh-wechat 插件 ─┐
                                      ├─ 本组件宿主 ── Codex app-server ── 项目文件
本机私人控制页面 ───────────────────────┘
```

**共享实时状态的是本组件网页与微信。外部 Codex 桌面端不是这套宿主的实时前端。**本组件可以发现本机项目、读取选定聊天的可见正文，并在原客户端空闲时恢复已保存聊天；不能截获外部桌面端正在弹出的审批，也不能实时跟随它的事件流。不要在两个客户端同时运行同一聊天。详见 [能力对照](docs/parity-0.6.md)。

这是独立社区项目，与 OpenAI、腾讯或微信没有隶属关系；“插件”指本地宿主加载的组件，**不是官方 Codex 插件市场条目**。

开发分支已实测官方桌面共享聊天、微信审批和文件回传，以及微信登记项目后在桌面显示并正确归属新聊天。见 [启用与恢复说明](docs/desktop-shared.md)。该能力不在 0.6.0 发行包中，最终打包与完整功能对照仍在进行；上文描述的是 0.6 独立模式。

## 三步开始

准备 Windows 10/11、**Node.js 24 或更新版本**及 npm、已登录且可用的 Codex CLI，以及自己的微信 ClawBot / iLink 账号。第一次选测试项目或项目副本。

下载完整仓库，在仓库目录打开 PowerShell。示例路径请替换成真实路径；需要原生 `codex.exe`，不能填写 `codex.cmd`。

**1. 安装并创建私人配置：**

```powershell
cd plugin
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 install -CodexExe "C:\实际安装目录\codex.exe" -ProjectPath "D:\Projects\wechat-demo" -ProjectTitle "测试项目"
```

脚本执行 `npm install`。能自动找到原生 Codex 时可省略 `-CodexExe`；已有桌面项目时可省略 `-ProjectPath`。安装不绑定微信、不运行模型任务，也不创建开机任务。

**2. 后台启动，打开私人页面：**

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\open-page.ps1
```

页面提供项目登记、聊天选择、消息、待审批／待回答请求，以及机器人添加绑定、二维码、重命名、解除绑定和错误记录。扫码绑定自己的账号后，从微信发一条测试消息。

**3. 先试只读需求：**

> 查看这个项目，解释主要文件和运行入口，先不要修改。

确认收到回答后，再试“把刚才的说明整理成文件发给我”。涉及写入时，先核对 Codex 提出的操作和审批，以实际结果确认文件生成与发送。

只试网页可用 `start -NoWechat`；已有进程须先停止再切换。长期禁用微信可在配置中设 `"wechat": false`。`httpOnly` 是模型传输兼容选项，与禁用微信不同。详细步骤见 [插件版使用指南](plugin/README.md)。

## 在微信怎么说

工作需求直接描述，例如“找出测试失败原因，先解释，再提出修改”“解释这份图表”“需要我选择方案时先问我”。附件作为不可信资料交给当前回合，其中的文字不自动构成操作授权。

| 目的 | 独立发送 |
| --- | --- |
| 列出／切换项目 | `有哪些项目`、`切换到 测试项目` |
| 列出／选择聊天 | `有哪些聊天`、`继续聊天 聊天标题`，也可使用列表编号 |
| 查看进度／停止 | `进度怎么样`、`停止任务` |
| 新建聊天 | `开始新对话` |
| 接收绑定聊天的后续结果 | `把后续结果发给我` |
| 停止跟随 | `停止跟随` |
| 查看模型／设置 | `有哪些模型`、`当前设置` |

管理语句整句匹配；含引用或混合指令时可能作为普通需求进入模型。完整命令用 `/help` 查看。“跟随”只覆盖本宿主收到的事件，不代表监听外部桌面端。

默认权限为 `read-only`，原生审批为 `on-request`。阅读完整预览后，用页面按钮或微信中的完整确认词回答；“好”“继续”不批准操作。页面与微信先完成的有效答复生效。完全权限须在聊天中另行明确启用，不作为启动默认值。详见 [安全与隐私](SECURITY.md)。

## 停止与自启动

在 `plugin` 目录执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 status
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 stop
```

确认手动运行正常后，用 `manage.ps1 startup` 登记当前用户登录触发的 `Codex-Wechat-Plugin` 计划任务；`manage.ps1 remove-startup` 取消。安装默认不登记，自动化测试不操作真实计划任务。

配置默认在 `%LOCALAPPDATA%\Codex-Wechat-Plugin\config.json`，脚本把状态放在其下的 `state`。微信凭据与状态是受目录权限保护的 **JSON 文件**，不是系统 keyring，也不是加密保险库。页面地址含访问凭据，不要分享地址或运行目录。

## 已验证与限制

自动化测试覆盖假网络、临时数据库、生命周期、认证、会话映射、审批和插件兼容。本机已通过真实微信消息、项目切换、普通文件回传、审批后写入、后台重启后恢复原聊天，以及网页发起任务后向微信推送结果的验证。

Windows 多行补丁另有兼容处理：部分 Codex 版本的 `apply_patch.bat` 会截断参数。组件提示模型通过同一原生 `codex.exe` 的补丁入口执行，仍经过命令审批。命令补丁路径和原生 `fileChange` 审批路径已分别完成真实模型验收；后者使用 CLI 0.171.0-alpha.13.2。不同 CLI 版本提供的工具可能不同，不同账号网络、长期运行及休眠恢复仍需各自环境验证。见 [能力与验证矩阵](docs/parity-0.6.md)。

## 版本与来源

| 入口 | 用途 |
| --- | --- |
| `plugin/` | 0.6 原生 Codex 宿主与 dsh-wechat 插件，本文默认路线 |
| Python 包／wheel、`src/steerwx` | 保留 0.5.0 兼容路线；安装 Python wheel 不会安装或启动 0.6 Node 宿主 |

旧路线见 [0.5 使用说明](docs/legacy-0.5.md) 与 [0.5 安全说明](docs/legacy-security-0.5.md)。不要将旧版 keyring、冻结补丁审批或 `config.toml` 流程套到 0.6。

保留上游 MIT 许可与署名，参见 [来源与改动](NOTICE.md)、[插件补丁记录](plugin/UPSTREAM_PATCHES.md)。

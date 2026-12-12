# codex-Wechat 0.7.0 预览版

在手机微信里给 Windows 电脑上的 Codex 发需求、跟进聊天、核对操作和接收文件。普通需求直接用中文说。网页用于扫码、查看连接和处理审批，关掉网页后后台仍可运行。

| 你想做什么 | 选择哪种模式 |
| --- | --- |
| 继续官方 Codex 桌面上的同一条聊天，手机接收进度和审批 | 桌面共享。使用下方双击入口，每次都从该入口启动桌面 |
| 不开官方桌面，单独用微信操作本机项目 | 独立运行。按下方 PowerShell 步骤安装。恢复已有聊天前先让原窗口空闲 |

准备 Windows 10/11、Node.js 24 或更新版本及 npm、已登录的 Codex 和自己的微信 ClawBot / iLink 账号。电脑要保持开机、联网。下载 [发行包](https://github.com/yang155177-netizen/codex-Wechat/releases) 并完整解压到一个固定目录，勿直接在压缩包里运行。

## 桌面共享，双击启动

1. 适用于 Windows 应用包安装的 Codex 桌面版和默认配置。等待现有任务结束，正常退出 Codex。若此前运行独立后台，先按下方步骤停止它。同一机器人只保留一个接收程序。
2. 双击根目录的 **Start-Shared.cmd**。首次运行会安装依赖、准备本机启动器、在当前用户 Codex 中登记微信工具并启用共享配置。不会自动关掉现有桌面或覆盖同名外部工具。
3. 首次绑定时，在打开的本机页面添加机器人，用手机微信扫码确认。已有有效绑定可直接使用。发“有哪些项目”，选好项目再发“有哪些聊天”，然后选择要继续的聊天。
4. 想收到电脑发起任务的后续结果，单独发“把后续结果发给我”。共享模式依赖桌面保持运行。断线时旧操作不会自动重发，请先检查任务状态。

已有自定义配置、升级时换过目录、需要恢复独立模式或启动失败，请看 [启用与恢复说明](docs/desktop-shared.md)。独立社区项目，与 OpenAI、腾讯或微信没有隶属关系，未上架官方插件市场。

## 独立运行，三步开始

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

管理语句请单独发送，完整命令用 `/help` 查看。独立模式只跟随本组件任务。共享模式可跟随已绑定的桌面聊天。

发送项目外的本地普通文件，需要额外核对路径、接收目标、大小和摘要，单独批准这一次。文件内容有变化时以审批时保存的副本为准。默认单文件上限 50 MiB，微信服务端也可能限制大小。

独立模式默认权限为 `read-only`，原生审批为 `on-request`。阅读完整预览后，用页面按钮或微信中的完整确认词回答；“好”“继续”不批准操作。页面与微信先完成的有效答复生效。共享模式沿用桌面权限，操作前请检查当前聊天的设置。详见 [安全与隐私](SECURITY.md)。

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

Windows 多行补丁另有兼容处理：部分 Codex 版本的 `apply_patch.bat` 会截断参数。组件提示模型通过同一原生 `codex.exe` 的补丁入口执行，仍经过命令审批。命令补丁路径和原生 `fileChange` 审批路径已分别完成真实模型验收；后者使用 CLI 0.171.0-alpha.13.2。不同 CLI 版本提供的工具可能不同，不同账号网络、长期运行及休眠恢复仍需各自环境验证。见 [能力与验证矩阵](docs/parity-next.md)。

## 版本与来源

| 入口 | 用途 |
| --- | --- |
| `plugin/` | 0.7 原生 Codex 宿主与 dsh-wechat 插件，本文默认路线 |
| Python 包／wheel、`src/steerwx` | 保留 0.5.0 兼容路线，单独安装 |

旧路线见 [0.5 使用说明](docs/legacy-0.5.md) 与 [0.5 安全说明](docs/legacy-security-0.5.md)。旧版的凭据存储和执行审批与当前版本不同。

保留上游 MIT 许可与署名，参见 [来源与改动](NOTICE.md)、[插件补丁记录](plugin/UPSTREAM_PATCHES.md)。

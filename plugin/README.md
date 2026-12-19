# Codex 微信插件版

这套版本把 dsh-wechat 插件接到本机 Codex。你可以在微信提交需求、接收回答和文件，也可以打开本组件的本地页面查看项目、聊天和运行情况。

**下文默认介绍独立模式。** 要用微信继续官方桌面聊天，请从根目录的 `Start-Shared.cmd` 启动，参阅 [桌面共享](../docs/desktop-shared.md)。独立模式下仅网页与微信共用实时回合，恢复桌面历史聊天前请让原窗口空闲。

## 开始前

- Windows 10/11，普通用户权限；电脑保持开机、联网。
- Node.js **24 或更新版本**，包含 npm。这条插件路线不需要 Python。
- 已安装并登录的 Codex CLI。先在自己的电脑完成 `codex login`，确认能够使用；程序需要原生 `codex.exe` 的完整路径。
- 如需微信入口，需要自己的微信 ClawBot / iLink 账号与绑定能力。源码、发行包均不包含他人的微信或 Codex 登录。
- 一个测试项目。第一次使用建议选项目副本。

下载完整仓库后，在仓库目录打开 PowerShell，进入插件目录：

```powershell
cd plugin
node --version
```

版本应为 `v24` 或更新。安装 Node 后如果命令仍找不到，请重新打开 PowerShell。

## 1. 安装并生成私人配置

把下面两处路径替换成自己电脑上真实存在的路径。`codex.cmd`、`codex.bat`、`codex.ps1` 不能代替原生可执行文件。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 install -CodexExe "C:\实际安装目录\codex.exe" -ProjectPath "D:\Projects\wechat-demo" -ProjectTitle "测试项目"
```

安装脚本会运行 `npm install`，并生成当前用户的私人配置。若已经能直接找到 `codex.exe`，可以省略 `-CodexExe`；已有桌面项目时可以省略 `-ProjectPath`。指定模型时增加 `-Model "账号可用的模型名"`，否则采用宿主默认模型。再次运行安装会保留已有配置，参数不会覆盖旧配置。

默认文件位置：

| 内容 | 位置 |
| --- | --- |
| 私人配置 | `%LOCALAPPDATA%\Codex-Wechat-Plugin\config.json` |
| 宿主状态、微信绑定、附件、运行记录 | 配置中的 `stateDir`；安装脚本默认使用上述目录下的 `state` |
| 后台日志 | `stateDir\logs` |

不要把这些内容复制进仓库、提交 Git，或随发布包发送。页面地址的 `#` 后面含访问凭据，也不要分享或截图传播。

需要自定义位置时使用 `-ConfigPath`、`-StateDir`、`-CodexHome`；前两项使用专用私人目录，不要填项目根目录、用户主目录或 Codex 自身数据目录。之后每条管理命令都使用同一份 `-ConfigPath`。

## 2. 后台启动并打开页面

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\open-page.ps1
```

宿主在隐藏窗口中运行，页面仅监听本机回环地址，不向局域网公开。脚本从私人运行记录打开页面，不把完整地址打印到终端。重复启动由宿主的单实例检查阻止。

暂时不接微信，可以先运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 start -NoWechat
```

这是本次启动的选项。若已启动，先停止再切换；要长期只用本地页面，在私人配置中将 `wechat` 整项设为 `false`。`httpOnly` 是 Codex 网络传输兼容选项，与是否启用微信不同。

默认 `wechat.autoLogin` 为 `false`，安装和启动脚本不会自动绑定微信。需要微信时，通过本地页面完成自己的绑定，再从微信发送一条测试消息。二维码和访问地址只在自己的设备上使用。

## 3. 先做一次小任务

微信中发“有哪些项目”，按列表发“切换到4，有哪些聊天”，再发“继续聊天 2”。请按实际列表替换序号。可以发“严格只读分析当前项目，解释入口”。收到回答后再试着请求一个结果文件。

默认权限是 `read-only`。需要执行命令或修改文件时，Codex 原生审批由本组件展示；核对具体命令、目录、修改内容后再选择是否允许。权限按聊天保存，权限切换不会自动应用到其他聊天。选择 `danger-full-access` 会关闭这类运行审批，命令具备当前 Windows 用户权限，应只在自己理解任务范围时使用。

附件、网页及项目文件中的文字都是任务资料，不是授权。微信收到“文件已发送”或服务器接受回执，也不等同于手机已经显示或你已经阅读。

独立模式登记项目只写入自己的 `projects.json`。桌面共享模式通过桌面入口登记项目，首次打开目录时可能需要在电脑上确认。两种方式都不直接改写桌面数据库。聊天历史仅展示有数量和长度上限的可见正文。

请求回传项目外普通文件时请给出本地完整路径。核对路径、大小、SHA-256 与接收对象后单独批准。审批后只发送之前保存的副本。若不确定文件内容，先拒绝。已接收附件和项目内普通文件仍可能触发 Codex 自己的工具审批。

## 停止、查看状态与重新打开

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 status
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 open-page
```

`stop` 先请求宿主正常退出；若超时，再核验进程确实属于这份配置，然后结束宿主及其子进程。停止可能中断未完成任务，不能撤销之前已经发生的文件修改或其他副作用。停止后需要重新 `start` 才能打开页面。

启动失败时，查看私人 `stateDir\logs` 中最新错误文件。只分享脱敏后的错误类型，不要公开完整日志、配置、二维码、数据库、聊天正文或运行记录。Node 版本过低、原生 Codex 路径错误、Codex 未登录、网络不可用都可能阻止启动或执行任务。

## 可选：登录 Windows 后自动启动

先确认手动启动及微信消息往返正常，再主动执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 startup
```

创建当前用户的 `Codex-Wechat-Plugin` 计划任务，在登录后隐藏启动，不要求管理员权限，也不会立刻启动服务。这是登录触发，不是休眠唤醒保证或持续守护。移动仓库、改变配置位置后重新运行此命令。

取消自启动：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 remove-startup
```

取消任务不会停止当前服务，也不会删除私人配置或微信绑定。卸载时先停止服务、取消自启动，再自行决定是否删除专用私人目录；源码目录与私人数据分开处理。

## 配置字段

配置使用 JSON，Windows 路径中的反斜杠要写成 `\\`。0.7 支持微信配置热更新：保存原配置文件后，在任务、审批、登录和文件发送结束时生效，管理页显示更新状态。无效配置保留当前设置；新实例启动失败会尝试恢复旧配置，不自动重发任务。宿主路径、端口、后端选择等设置以及代码升级仍需重启。`--no-wechat` 启动的实例始终不启用微信。

| 字段 | 用途 |
| --- | --- |
| `stateDir` | 本组件独立的私人数据目录，使用绝对路径 |
| `codexHome` | 已有 Codex 数据目录；默认使用 `CODEX_HOME` 或用户目录下的 `.codex` |
| `executable` | 原生 `codex.exe` 完整路径 |
| `model` | 模型名称；`null` 使用默认选择 |
| `httpOnly` | Codex 的 HTTP 传输兼容选项，默认 `false`；只在需要避开 WebSocket 的网络中按实际测试启用 |
| `port` | 本地端口，`0` 自动选择空闲端口 |
| `defaultPermission` | 新聊天默认权限：`read-only` 或 `workspace-write`；完全权限须在聊天中单独启用 |
| `projects` | 额外登记项目，元素为 `{"path":"D:\\Projects\\demo","title":"示例"}` |
| `wechat` | 设为 `false` 或 `{"enabled":false}` 禁用微信，保留本机页面。默认 `autoLogin:false`；显式设为 `true` 时允许插件在未绑定时发起登录 |
| `wechat.qrInCard` | 默认 `true`；显式设为 `false` 时不注册微信二维码管理卡片路由，适用于自行使用命令行绑定的配置 |
| `wechat.progress` | `brief` 默认每回合最多一条工具进度，`off` 关闭进度，`verbose` 显示去重后的详细进度。审批与最终结果独立发送 |
| `wechat.media.maxOutboundBytes` | 单个回传文件的字节上限，默认 50 MiB；宿主与微信插件采用同一值，修改后在空闲时一起更新。提高上限不保证微信服务端接受，实际还受网络与上传超时影响 |
| `wechat.media.dir` | 可选的附件缓存绝对路径；使用新的空目录或本组件已标记的专用目录，启动时保护目录权限；不填则使用 `stateDir\\wechat\\media` |

## 验证范围与来源

自动化检查使用临时目录、假模型、假网络和假数据库，不绑定真实账号，也不创建实际开机任务。辅助脚本可单独检查：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\test-helpers.ps1
npm test
```

安装、扫码、首次消息往返、不同网络和休眠后的恢复仍应在你自己的测试环境验收。不要把“自动化测试通过”理解为已经验证你电脑上的真实微信连接。

插件源码来自 MIT 许可的 dsh-wechat，保留上游许可证及署名，详见 `vendor/dsh-wechat/LICENSE` 与仓库 `NOTICE.md`。本项目与腾讯、微信、OpenAI 没有隶属关系。

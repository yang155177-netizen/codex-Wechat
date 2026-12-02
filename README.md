# codex-Wechat

**在手机微信中，让自己 Windows 电脑上的 Codex 分析项目；核对补丁并批准后，再修改文件。**

电脑使用独立 Codex CLI，与 VS Code 共享已保存的项目文件。你可以离开电脑后从微信提交任务、查看状态、接收结果文件；不会接管 VS Code 中正在进行的 Codex 会话。

```text
手机微信 ⇄ 微信 ClawBot / iLink ⇄ 你的 Windows 电脑
                                  ├─ 独立 Codex CLI：只读分析、生成修改提案
                                  ├─ 明确审批后：应用已冻结的文件修改
                                  └─ 任务记录、文件回传、登录自启动
```

基于 [SteerWX](https://github.com/samzhou1972/steerwx) 的分享版，参考 [dsh-wechat](https://github.com/zgat/dsh-wechat) 的 iLink 文件传输设计。保留 MIT 许可证及上游署名，详见 [来源说明](NOTICE.md)。这是独立社区项目，与腾讯、微信、OpenAI 没有隶属关系。

## 能做什么

- 在微信直接说需求，收到受理回复，完成后收到正文摘要。
- 用“进度怎么样”“取消当前任务”“把结果发给我”管理任务。
- 自动衔接本入口当前项目的对话；用“开始新对话”重新开始。
- 先生成可阅读的文件差异，15 分钟内明确批准才写入。
- 下载完整结果文件；收到的附件仅隔离保存，不自动打开或执行。
- 可选 Windows 登录自启动、进程缺失恢复和轮转日志。

当前主要面向个人 Windows 电脑。旧命令版本曾完成真实微信收发、独立 Codex 调用、只读策略拒绝写入、会话续接、文件接收和审批写入验证。本次新增自然语言入口仅做离线验证（临时数据库、假模型和假网络），尚未完成真实微信／模型联调，也未安装到运行中的实例。长期无人值守、休眠唤醒以及不同账号／网络环境仍需要自行验收。

## 开始前准备

每位使用者都需要自己的环境和登录，**下载本仓库不会获得作者的微信绑定或 Codex 账号**。

| 准备项 | 如何确认 |
|---|---|
| Windows 电脑 | 使用普通用户登录，保持开机和联网 |
| Python 3.11 或更新版本 | 在 PowerShell 运行 `py -3 --version` |
| Git | 运行 `git --version` |
| Codex CLI 和可用账号 | 先按 [Codex 官方指南](https://developers.openai.com/codex/cli/)安装，再运行 `codex login`，确认本机可以使用 |
| 微信 ClawBot / iLink 能力 | 账号需能完成扫码绑定；是否可用由微信服务决定 |
| 一个测试项目 | 第一次建议用空 Git 仓库或项目副本 |

只用本文的 Codex 功能，不需要 Chrome、ChatGPT 网页登录或 API key。Codex 自身的模型访问权限、网络条件和使用额度仍然适用。

## 第一次安装

以下命令在 **PowerShell** 中运行。用 GitHub 页面上的 **Code → Download ZIP** 下载并解压，也可以使用 Git 克隆；然后打开解压后的项目文件夹，在该目录打开 PowerShell。

### 1. 安装依赖

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install .
```

这会把依赖安装到项目自己的 `.venv`，不要求激活虚拟环境。不要从朋友电脑复制 `.venv`。

### 2. 准备测试项目并配置

下面用 `D:\Projects\wechat-demo` 举例，请替换成自己的路径。已有 Git 项目可直接使用，不必重新初始化。

```powershell
git init "D:\Projects\wechat-demo"
.\.venv\Scripts\python.exe scripts\manage.py setup --project "D:\Projects\wechat-demo" --name demo
```

`demo` 是以后在微信中使用的项目别名。配置工具会寻找原生 `codex.exe`，并在 `%LOCALAPPDATA%\codex-Wechat` 下创建私人配置；不会把实际项目路径写回仓库，也不会覆盖已有配置。

如果自动查找失败，指定真正的 `.exe`，不要填写 `codex.cmd`、`codex.bat` 或 `codex.ps1`：

```powershell
.\.venv\Scripts\python.exe scripts\manage.py setup --project "D:\Projects\wechat-demo" --name demo --codex "C:\实际安装目录\codex.exe"
```

如需指定模型，可在首次 setup 时增加 `--model "你账号可用的模型名"`。示例路径和模型名不能原样照抄。

### 3. 扫码绑定微信

```powershell
.\.venv\Scripts\python.exe scripts\manage.py login
```

程序会生成并打开二维码图片。立即用手机微信扫一扫，按手机提示确认；如果要求配对数字，在终端输入。看到登录成功后继续。二维码过期时重新运行本命令，不要继续扫旧图。

### 4. 启动并发第一条消息

```powershell
.\.venv\Scripts\python.exe scripts\manage.py run
```

先保持这个 PowerShell 窗口打开，在手机微信的对应 ClawBot 对话中发送：

```text
查看任务
```

第一次应回复暂无任务的提示。接着发送：

```text
查看当前项目目录，简要说明内容，不修改文件。
```

只配置一个项目时自动选中；配置多个项目且尚未选择时，程序会列出别名，请回复 `demo` 或 `切换到 demo` 后再发需求。

完成后直接说“把结果发给我”获取完整结果，继续问“刚才提到的入口文件主要做什么？”即可衔接本入口的上下文。“开始新对话”会停止自动衔接之前的分析；切换项目也会隔离旧上下文。历史任务和待审批修改仍保留；尚未开始的自然语言请求若遇到项目或对话切换，会提示重新提交，避免在错误项目执行。需要明确续接历史任务时，可在需求中写出本入口任务的完整编号。

常用控制语句由本地立即处理，不等待模型任务队列；其他措辞先调用一次 Codex 理解意图，再执行实际分析或生成提案，因此通常多一次模型调用，会增加等待时间和额度消耗。自然语言也不能突破下文的执行限制。

## 试一次审批写入

在测试项目中，发送：

```text
新建 HELLO_WECHAT.md，内容为“微信与本地 Codex 已连接。”，不修改其他文件。
```

程序先生成补丁，状态变为 `awaiting_approval`。此时文件还没有写入。

1. 阅读微信中的差异预览；预览可能截断，说“把结果发给我”获取完整差异，核对路径和内容。
2. 认可后，发送完整的“确认修改”；不认可则发送“拒绝修改”。
3. 在 VS Code 查看新文件。审批后不自动执行测试命令、提交 Git 或部署。

自然语言确认只接受完整的“确认修改”“同意修改”“批准修改”或“确认应用”，不能把“好”“继续”“ok”、引用的确认文字或询问是否确认当成批准。确认只允许绑定用户本人，对已成功发出预览、仍在有效期内的冻结提案生效，一次有效；不是授权模型自由修改。

当前项目只有一份仍有效且已发送预览的待审批修改时可以直接确认；有多份时程序会要求完整任务编号。例如 `确认修改 <完整任务ID>`，其中 `<完整任务ID>` 是占位符，请替换为程序列出的 32 位完整编号，不保留尖括号。拒绝、取消、查询和取文件也可以在对应语句后加完整任务编号。

若等待期间源文件被其他程序改动，会拒绝覆盖，需重新提出修改要求生成提案。审批前先保存 VS Code 中未保存的编辑。

## 可选：兼容旧斜杠命令

| 命令 | 作用 |
|---|---|
| `/codex demo 问题` | 新建只读分析任务 |
| `/tasks` | 最近 10 个任务 |
| `/status 任务ID` | 查询状态 |
| `/result 任务ID` | 摘要及结果文件 ID |
| `/resume 任务ID 后续问题` | 续接本入口已完成的只读任务 |
| `/write demo 修改要求` | 生成待审批补丁 |
| `/approve 任务ID` | 应用这份已经冻结的补丁 |
| `/reject 任务ID` | 拒绝补丁 |
| `/cancel 任务ID` | 取消排队／执行中的任务；已开始应用的补丁不能中途取消 |
| `/file 文件ID` | 回传已登记产物，不能指定任意本机路径 |

普通使用无需记住上述命令；它们保留给熟悉旧版本的用户。发送命令时使用半角 `/`，命令后不要附带逗号。附件不会自动成为 Codex 输入；图片、语音、视频和文件先保存到隔离目录。

## 可选：登录后自动启动

先确认前台流程正常，再按 Ctrl+C 结束前台运行，然后执行：

```powershell
.\.venv\Scripts\python.exe scripts\manage.py install-startup
.\.venv\Scripts\python.exe scripts\manage.py status
```

创建当前用户的 `codex-Wechat-Bridge` 计划任务：窗口隐藏、登录触发、每分钟保活，已有进程时不重复启动。不需要管理员账号或保存 Windows 密码。

禁用以后的自动启动：

```powershell
.\.venv\Scripts\python.exe scripts\manage.py disable-startup
```

这不会强行终止正在处理的任务。需要立即停机时，先等待任务结束，再在 Windows 任务计划程序中对 `codex-Wechat-Bridge` 选择“结束”。删除自启动任务用 `remove-startup`，私人配置和结果会保留。电脑注销、睡眠或关机期间不能远程执行；仅停留在 Windows 登录界面也不会启动。移动项目目录或重建虚拟环境后，请重新检查自启动路径。

## 数据、隐私与限制

- 分享的是源码。微信 token 和回复凭据保存在系统 keyring；配置、任务库、日志、二维码和结果保存在本机私人运行目录，不能发给朋友。
- 使用官方 Codex 时，项目上下文可能发送到所选模型服务；文件回传经过微信服务器。**“本地运行”不等于“完全离线”。**
- 新手配置默认独立于用户 Codex 配置，并关闭本次子进程的插件、hooks、apps 和 memories；不修改用户全局 Codex 设置。项目级指令与同账号本机程序仍在信任范围内。
- 分析和提案生成使用独立只读 Codex；没有任意 shell 执行、网络操作或部署的远程授权接口，确认仅应用已冻结的文本修改，不接管 VS Code 现有会话。
- 当前项目和对话代次保存在本机 SQLite，重启后保留；上下文按用户、项目和代次隔离。
- 最多修改 20 个 UTF-8 文本文件，单文件 256 KiB，总内容 1 MiB；不支持删除、重命名、二进制写入或新建目录。多文件修改可能部分完成，需查看备份和记录。
- 文件传输上限 20 MiB。服务器接受发送不代表手机已显示；网络中断仍可能导致延迟或重复消息。
- 日志可能包含项目内容。报告问题前请按 [安全与隐私说明](SECURITY.md) 脱敏。

更多：[故障排查](docs/TROUBLESHOOTING.md) · [架构](docs/ARCHITECTURE.md) · [开发与验证](docs/DEVELOPMENT.md) · [来源与许可](NOTICE.md)

兼容说明：为了复用上游代码，Python 模块仍叫 `steerwx`，保留 `python -m steerwx` 和旧 `clawbridge` 入口；新手请优先使用本文的 `scripts/manage.py`，避免混用运行目录。继承的 Chat/Work 功能不属于本指南的验收范围。

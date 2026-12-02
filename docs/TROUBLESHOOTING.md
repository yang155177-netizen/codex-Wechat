# 故障排查

先运行：

```powershell
.\.venv\Scripts\python.exe scripts\manage.py status
```

该命令显示私人数据位置、配置文件是否存在及后台任务状态；不会验证微信绑定或项目路径。请另外在私人配置中检查项目路径，运行 `/tasks` 检查微信收发。不要把输出中的个人路径、账号标识或整个运行目录发到公开 Issue。

| 现象 | 处理 |
|---|---|
| `py` 不是命令 | 安装 Python 3.11+，重新打开 PowerShell；已有 `python` 时先确认其版本 |
| 找不到 `codex.exe` | 完成官方 Codex CLI 安装；setup 时用 `--codex` 指定原生 exe；npm 的 cmd/ps1 包装脚本不能直接用 |
| 配置已存在 | setup 为防覆盖而停止。按它显示的位置打开私人 config.toml，修改项目路径；不要删除整个运行目录重来 |
| 找不到项目／不是 Git 仓库 | 检查 `[projects.demo]` 的 root；测试空目录可以先运行 `git init` |
| 二维码过期／一直转圈 | 重新执行 login，扫最新图；确认手机网络、微信端能力和确认步骤；不要分享二维码 |
| 微信有多个旧绑定 | 确认当前二维码对应的对话；不要同时启动多个读取同一绑定的程序 |
| 微信只返回命令列表 | 使用 `/tasks` 等完整命令；不要附逗号、反斜杠或全角斜杠 |
| 任务卡住／超时 | 先用同账号检查本机 Codex 是否可用；查看任务目录的错误类型。默认 `http_only=true` 可避免部分网络的 WebSocket 超时 |
| `prepare failed` 或没有回复 | 在正确微信对话再发送一次 `/tasks` 刷新回复路由；若持续失败，检查绑定或服务状态，不要循环刷屏 |
| 状态 `awaiting_approval` | 不是卡住；下载 review.md 阅读后发送对应 `/approve` 或 `/reject` |
| 审批已过期／文件发生变化 | 重新 `/write` 生成提案，不要重复批准旧任务 |
| `partial` 或 `interrupted` | 先检查本机任务的 application/apply.json 与备份，核对已应用文件，不要盲目重试 |
| 重启后不运行 | 需要登录设置计划任务的同一 Windows 用户；用 status 检查任务状态，再在任务计划程序检查动作路径和虚拟环境是否仍存在 |
| 结束进程后又启动 | 每分钟保活会恢复。先 disable-startup，再在任务计划程序结束空闲实例 |
| 微信 token 过期 | 先停用旧后台实例，再运行 login 重新绑定；完成后重新启动 |

## 增加项目

编辑私人 config.toml，加入一个新的别名：

```toml
[projects.another]
root = 'D:\Projects\another'
```

保存后，在没有活动任务时重启桥接器。微信使用 `/codex another ...`。不要把真实配置提交到仓库。

## 前台与后台

排错时先禁用后台任务并结束空闲实例，再用 `manage.py run` 在前台观察。不要同时开前台和后台。一个用户／一个私人运行目录只运行一个桥接器。

修改了源码后，需要重新执行 `.\.venv\Scripts\python.exe -m pip install .` 更新虚拟环境中已安装的包，再重启进程。移动源码目录或更换虚拟环境后，自启动任务的路径也需要更新。

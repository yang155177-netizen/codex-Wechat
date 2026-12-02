# 开发与验证

Python 3.11+，优先 Windows。建议在独立虚拟环境运行：

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e . pytest
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m pip wheel . --no-deps --wheel-dir dist
```

测试网络使用假响应，Codex 使用测试专用子进程，不需要真实微信或模型账号。Windows 符号链接测试可能因系统权限跳过；目录联接和硬链接有独立测试。禁止在测试中注册真实自启动任务或覆盖开发者凭据。

已有行为覆盖：消息去重和游标持久化、所有者隔离、审批过期与重复、文件冲突、路径和链接限制、超时／取消、Windows 子进程树清理、媒体加解密和大小限制、iLink 仅含 message_id 的成功响应、换绑后的发件箱隔离。

真实部署请另外验证：微信扫码、只读项目分析、明确会话续接、文件回传、本人批准的小补丁、登录启动和退出恢复。离线测试不能替代不同账号／网络下的验收。睡眠唤醒和长期运行尚无统一保证。

发布流程：只包含 Git 跟踪的源码与通用文档，保留 LICENSE/NOTICE；检查提交内容和历史，排除个人配置、运行目录、数据库、QR、截图、虚拟环境及凭据。不要把本机生成的运行数据当作测试样本提交。

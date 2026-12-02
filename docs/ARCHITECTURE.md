# 架构

```text
WeChat / iLink
  │ messages + cursor
  ▼
task_bridge ── durable inbox / outbox ── tasks.sqlite3
  │ commands                            │ task state + ownership
  ▼                                     ▼
task_service ── FIFO worker ── adapters/codex_runner
  │                              │ stdin prompt / JSONL events
  │                              ▼
  │                        independent Codex CLI (read-only)
  ▼
proposals ── frozen hash + owner approval ── bounded text-file replacement
  │
  └─ artifacts ── channels/media ── WeChat file delivery
```

`channels/` 处理微信文本、绑定和加密媒体；`adapters/` 处理独立 Codex 子进程；`tasks.py` 用 SQLite 保存任务、游标、去重记录、产物和发件箱。`proposals.py` 校验项目内路径、文件哈希、修改限制，并保存应用备份和日志。`runner.py` 管单实例和轮转日志；`scripts/` 提供分享版配置及 Windows 启动管理。

轮询、收件和发件互相独立，一个 FIFO worker 运行 Codex。运行时优先处理已持久化任务；收件队列中的慢附件仍会延后同队列的后续命令。重启后将已开始但未完成的工作标为 interrupted，不自动重放文件写入。排队任务可继续执行。

审批不是对模型未来行为的一揽子授权：它只允许本地应用此前冻结的 UTF-8 文本替换。明确会话 UUID 只能来自当前入口已完成的只读任务；不查找或接管 VS Code 当前会话。

兼容模块 `conversation.py`、ChatGPT 浏览器适配器和 Work observer 源于上游，保留用于兼容，但不参与新手 Codex 主流程。对它们的可用性不作本版本实机验收承诺。

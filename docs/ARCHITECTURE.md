# 架构

```text
WeChat / iLink
  │ messages + cursor
  ▼
task_bridge ── durable inbox / outbox ── tasks.sqlite3
  │ text / optional commands            │ task state + ownership
  ▼                                     │ dialogue project + generation
dialogue ── local controls              │
  │ queued natural requests             │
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

`natural_language.py` 定义受约束的意图 JSON 和完整控制语句；`dialogue.py` 管项目选择、上下文衔接、控制目标校验和自然语言通知。常用“进度怎么样”“取消当前任务”“把结果发给我”、明确确认等直接本地处理；其他措辞作为持久任务进入 FIFO worker，先调用只读 Codex 分类，再交给现有分析／提案执行路径。模型没有 approve 动作；非法 JSON、未知动作、陌生项目或未提供的任务编号不会执行。分析／提案通常因此增加一次模型调用、等待时间和额度消耗。

`channels/` 处理微信文本、绑定和加密媒体；`adapters/` 处理独立 Codex 子进程；`tasks.py` 用 SQLite 保存任务、游标、去重记录、产物和发件箱。`proposals.py` 校验项目内路径、文件哈希、修改限制，并保存应用备份和日志。`runner.py` 管单实例和轮转日志；`scripts/` 提供分享版配置及 Windows 启动管理。

轮询、收件和发件互相独立，一个 FIFO worker 运行 Codex。运行时优先处理已持久化任务；收件队列中的慢附件仍会延后同队列的后续命令。重启后将已开始但未完成的工作标为 interrupted，不自动重放文件写入。排队任务可继续执行。

仅配置一个项目时自动选择；多项目且未选择时要求别名。“切换到 demo”选择项目，“开始新对话”增加对话代次并隔离旧上下文，不删除既有任务和待审批修改。SQLite 持久保存当前项目和代次。执行时按用户、项目、项目根目录及代次寻找本入口之前成功分析或生成提案的自然语言会话，再恢复独立只读 Codex 上下文；连续排队请求在执行时选择上下文。提案会话的衔接会明确上轮状态，不能把待审批内容当成已写入。不会读取或接管 VS Code 的已有会话。

自然语言批准仅通过本地完整确认语句，不由模型推断：“确认修改”“同意修改”“批准修改”“确认应用”。问句、引用或“好”“继续”“ok”不能批准。目标必须属于当前用户、冻结提案仍有效且预览已成功发出；当前项目有多份有效且已发送预览的待审批修改时必须追加完整任务编号。确认消息与选定目标先持久化，重放不重新选择目标。旧 `/approve 任务ID` 保留显式编号审批路径。

审批不是对模型未来行为的一揽子授权：它只允许本地应用此前冻结的 UTF-8 文本替换，不开放任意 shell、网络操作或部署接口。附件仅隔离保存，文件回传限所属任务的登记产物。

兼容模块 `conversation.py`、ChatGPT 浏览器适配器和 Work observer 源于上游，保留用于兼容，但不参与新手 Codex 主流程。对它们的可用性不作本版本实机验收承诺。

自然语言入口的自动化验证使用临时数据库、假 Codex 和假网络；真实微信／Codex 验收需在部署后另外进行。

Windows 子进程固定关闭登录 shell，并提示模型使用安全解析器支持的简单只读语法，避免逗号属性列表等无法解析的形式；这只是兼容提示，不是权限边界。实际仍由 Codex 的 read-only 与 approval_policy=never 决定命令能否运行。收到命令拒绝事件后，即使模型正常结束并输出说明，任务也标记为 failed，保留原始结果供排查，不会进入补丁审批流程。

排队任务只将先于自身插入数据库的任务作为操作候选，按 SQLite 行顺序判断，不受时间戳重复影响。开始处理时若项目或代次已改变，请求停止并要求重新发送。新对话保留用于状态查询的最小任务元数据，不向意图分类器发送旧代次的聊天正文。明确指定任务编号时，仅可续接本人、本项目且来自本入口的成功只读执行会话。

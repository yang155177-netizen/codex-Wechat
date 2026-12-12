# 0.7 Node.js 架构

微信 iLink 由 `plugin/vendor/dsh-wechat` 收发。它和本机管理页共用 `plugin/host/main.mjs` 创建的宿主。`codex-host.mjs` 关联聊天身份、任务、审批及工具调用。

- 独立模式由 `rpc.mjs` 启动原生 Codex 子进程。共享模式由桌面启动转发程序，`desktop-proxy.mjs` 保留桌面主连接，`desktop-connection.mjs` 负责辅助连接和重连。
- 微信绑定在本机保存。配置变化由 `config-reload.mjs` 校验，切换时暂停收件，等待已开始的工作完成。后端断开不自动重复提交任务。
- 项目登记和历史读取见 `desktop-projects.mjs`、`catalog.mjs`。文件回传用 `outbound-file.mjs` 准备副本，桥接层检查接收人和内容摘要。

详见 [共享模式](desktop-shared.md) 和 [安全说明](../SECURITY.md)。

# 历史架构，以下仅适用于 0.5 Python 版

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

文件审批只允许本地应用此前冻结的 UTF-8 文本替换，不会自动批准命令。附件仅隔离保存，文件回传限所属任务的登记产物。

兼容模块 `conversation.py`、ChatGPT 浏览器适配器和 Work observer 源于上游，保留用于兼容，但不参与新手 Codex 主流程。对它们的可用性不作本版本实机验收承诺。

自然语言入口的自动化验证使用临时数据库、假 Codex 和假网络；真实微信／Codex 验收需在部署后另外进行。

Windows 子进程固定关闭登录 shell，并提示模型使用安全解析器支持的简单只读语法，避免逗号属性列表等无法解析的形式；这只是兼容提示，不是权限边界。实际仍由 Codex 的 read-only 与 approval_policy=never 决定命令能否运行。收到命令拒绝事件后，即使模型正常结束并输出说明，任务也标记为 failed，保留原始结果供排查，不会进入补丁审批流程。

排队任务只将先于自身插入数据库的任务作为操作候选，按 SQLite 行顺序判断，不受时间戳重复影响。开始处理时若项目或代次已改变，请求停止并要求重新发送。新对话保留用于状态查询的最小任务元数据，不向意图分类器发送旧代次的聊天正文。明确指定任务编号时，仅可续接本人、本项目且来自本入口的成功只读执行会话。

## 桌面项目与历史参考

`desktop_catalog.py` 通过只读 SQLite 连接访问 Codex 本机项目、聊天元数据及选定聊天的正文；不使用登录凭据、不恢复原聊天。`desktop_dialogue.py` 将手工项目和桌面项目合并，显式配置优先，重名生成唯一名称。`desktop_state` 按所有者持久化最近显示的聊天列表及导入正文。选择会再次验证项目根目录、代次与聊天范围；导入会重开本入口代次，后续任务获得有长度限制的历史 JSON 参考。切换项目或新对话删除选中上下文。

任务接受时保存根目录；意图返回后再次检查，主执行器使用固定到该根目录的配置快照。目录刷新不能把已接受任务转向另一目录。Codex CLI 使用 `--skip-git-repo-check` 支持普通文件夹，read-only 和 never 参数不变。

## 独立命令审批

`execute` 意图经只读 CLI 和严格 JSON Schema 生成一个命令计划。`execution.py` 解析程序绝对路径，固定字面参数，保存程序和可识别文件参数的 SHA256、根目录身份与时限。`execution_service.py` 保存冻结文件及差异独立的命令预览，任务进入 `awaiting_execution_approval`。

本地完整“确认执行”通过所有者、期限、已发送预览及计划完整性检查后，原子转换到 `execution_queued`。长命令必须有完整预览文件的发送成功记录。FIFO worker 转为 `executing`，再次验证冻结计划，用隐藏进程和 Windows Job 运行。结果使用独立 `executed:` 通知键，避免被预览的 `finished:` 去重记录吞掉；文件回传改指向执行输出。重启将已批准的排队命令与运行命令标记为 interrupted，避免重放副作用。

此进程使用当前用户权限，工作目录不是沙箱。依赖、环境、嵌入命令和并发本地修改不受完整冻结保护；取消或超时不能撤销已经发生的副作用。

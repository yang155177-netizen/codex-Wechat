# 桌面共享模式（0.9.2 预览）

此模式让微信和 Codex 桌面端连接同一个原生后端，继续同一条聊天。桌面端和微信可以在同一条聊天上接续工作，具体测试范围见 [验收记录](parity-next.md)。

## 双击启动与升级

默认安装使用仓库根目录的 `Start-Shared.cmd`。先正常退出桌面，保留原有微信绑定。初次运行会准备依赖、微信工具和共享配置。以后仍使用同一入口。需要检查本机条件时，在根目录执行以下只读检查。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\plugin\scripts\start-shared.ps1 -CheckOnly
```

- 若 `otherWeixinService` 为真，检测到了另一套接收程序。双击入口会暂停，避免同一机器人抢收消息。脚本不读取其他服务的账号，不能判断是否同一个绑定。
- 若 `desktop` 为 `unproxied-running`，先保存工作并退出普通桌面程序。共享入口不会关闭它。
- 已安装独立版时，等所有任务和审批完成，从原安装的 `plugin` 目录执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 stop`。升级建议沿用原目录，保留目录外的私人配置。已登记登录启动且更换了目录的用户，需要在新目录重新登记。
- 已登记共享工具而需要迁移目录时，先在旧版停止后台并执行下方 `restore`，再从新目录双击。如果检测到用户编辑过的工具设置，脚本会保留它们。
- 服务首次检查最多等约一分钟，未确认连接会尝试打开本地页面。桌面连接状态和微信登录状态分开显示，扫码只需要在微信未绑定或过期时进行。
- 在其他目录或非默认账户配置中安装，请使用后面的手动步骤。共享模式登记的微信工具会出现在该 Codex 配置中，只有成功核对聊天与当前任务身份的调用才能进入微信。

## 与独立模式的区别

| 场景 | 桌面共享模式 |
| --- | --- |
| 桌面发起任务 | 微信可跟随选中聊天的结果，收到原生审批和提问 |
| 微信发起任务 | 使用同一原生聊天和桌面管理的模型、权限 |
| 审批 | 桌面或微信首先提交的有效答复生效；不会替另一端自动批准 |
| 子任务 | 由原生来源证明归属后跟随；明确停止会先停止已确认的活动子任务 |
| 关闭微信组件 | 只断开微信辅助连接，桌面任务继续运行 |
| 桌面暂时断开 | 页面和机器人保持运行，暂停接收新任务，自动等待重新连接 |
| 重连 | 重新读取聊天状态，不自动重发写入或其他旧操作 |
| 项目 | 读取桌面项目；新登记通过桌面正式入口完成，保留文件夹确认；新聊天携带真实项目身份 |
| 模型和思考深度 | 可从微信调整当前共享聊天，等待原生确认后回复 |

先发 `有哪些项目`，再发 `切换到4，有哪些聊天`，将 4 换成对应编号。回复 `继续第二个` 选一条已有聊天。查看和选择可离线进行，后续工作需要桌面连接。选定后说 `把后续结果发给我` 可主动跟随。审批前须核对完整操作，再单独回复 `允许`、`拒绝` 或 `取消`。

用 `进度怎么样` 区分微信排队、网页和桌面工作。`取消排队` 不会中断正在运行的任务。若要终止来自其他客户端的回合，请按提示单独发 `停止桌面任务` 或 `停止网页任务`。停止请求不回滚已发生的写入。

登记已有目录可以说 `添加项目 "D:\Projects\demo"`。新项目默认使用文件夹名称；桌面可能要求确认该文件夹，未确认时不会宣称登记成功。目录已属多个项目时，请用“有哪些项目”按序号选择目标。列表会标注“共用目录”。文件夹名称里的空格需要保留引号。

当前聊天可以说 `切换模型 模型标识`、`思考深度 high`、`权限模式 read-only`。权限变更会等待原生状态确认，但当前官方桌面的权限选择器可能保留自己的选择，并在桌面发送下一条消息时覆盖原生设置。**微信确认的权限适用于微信发起的下一回合；从桌面发送前请检查桌面权限选择器。** 本组件不把权限按钮显示同步列为已验证能力。

## 手动启用步骤

先按主 README 安装 Node 宿主并绑定微信，确认独立模式可用。在仓库的 `plugin` 目录打开 PowerShell。启用前等待现有任务结束。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 prepare
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 install-tools
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 enable-bridge
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 start
```

准备操作会在当前用户的私人目录构建启动转发程序。安装工具只登记本组件的 `codex_wechat_desktop` MCP 服务；遇到同名的非本组件配置会拒绝覆盖。启用连接只修改宿主的两个桌面连接配置字段，并保存可恢复记录。

接着正常退出 Codex 桌面端，使用以下入口重新打开：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 start
```

已运行的桌面进程不会因为再次点击启动而获得新设置，因此启动脚本会要求先退出。脚本只为新进程设置启动路径，不改系统环境变量、不替换官方程序、不接管现有进程管道。桌面更新后路径失效时，重新执行 `prepare`；原有微信凭据继续保留。

打开私人页面，确认连接状态后，从微信选择项目和聊天，再说“把后续结果发给我”。首次调用文件回传或提问工具时，可能需要原生工具审批。

如使用自定义宿主配置，给 `manage.ps1` 和 `desktop.ps1 enable-bridge` 传入同一个 `-ConfigPath`。`prepare -WebRuntimeFile` 必须指向该配置 `stateDir` 下的 `runtime.json`。如使用自定义 Codex 配置目录，给 `install-tools` 传入 `-CodexHome`。

仅在已使用独立桌面配置目录时，启动可传入 `desktop.ps1 start -UserDataPath "D:\CodexProfile"`，目录必须已存在。启动器把目录同时传给桌面和桥接程序，避免微信打开项目时误选普通窗口。一般安装不需要此参数。

## 恢复独立模式

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\manage.ps1 stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\desktop.ps1 restore
```

正常退出桌面后，从原来的官方快捷方式打开；再运行 `manage.ps1 start` 恢复独立机器人。恢复只撤销本组件拥有且未被后来修改的配置。发现用户后续编辑时会保留编辑并明确报错，不会用旧备份覆盖整个配置文件，也不会删除聊天或微信绑定。

## 故障排查

- 页面显示等待桌面连接：确认桌面通过共享入口启动，且已完成登录和组织设置加载。
- 检测到多个共享端点：组件不会猜测要控制哪一个；关闭多余的测试桌面后等待重连。
- 断开期间发送需求：本次需求会被拒绝，连接恢复后请重新发送；不要假定它已经排队。
- 无法登记同名工具或恢复配置：检查脚本提示的私人所有权记录。保留现有编辑，不要直接覆盖整个配置文件。
- 桌面提示组织设置无法加载：按桌面提示处理网络或登录问题；本组件不会跳过该检查。

私人目录、备份、运行记录和页面地址可能含凭据或个人路径。分享时只分发源码或发行包，不要打包 `%LOCALAPPDATA%\Codex-Wechat-*` 或 `.codex`。

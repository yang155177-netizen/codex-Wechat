# Desktop Shared Backend Implementation Plan

> Execute this plan with the executing-plans workflow. The user has authorized implementation and testing; do not change the running desktop launch path until isolated verification succeeds.

**Goal:** Share one native Codex backend between the existing desktop frontend and the authenticated WeChat component, including live turns and approvals.

**Architecture:** A transparent desktop-owned stdio proxy forwards native messages and exposes an authenticated local auxiliary connection. A scoped message router separates request IDs and subscriptions. The WeChat host connects as an auxiliary client and never owns or kills the desktop backend.

**Tech Stack:** Node.js 24, Windows private directory ACLs, native Codex JSON-RPC, existing dsh-wechat adapter.

## 1. Pure routing core

Files: create `plugin/host/desktop-mux.mjs` and `plugin/test/desktop-mux.test.mjs`.

- [x] Write failing tests for desktop/auxiliary ID collisions, response correlation and subscription filtering.
- [x] Add mirrored approval tests: complete requests, allowed decisions, first-answer wins, stale answers ignored.
- [x] Verify auxiliary disconnect leaves the backend and desktop running.
- [x] Implement the bounded router; no sockets, process launch or global configuration in this module.
- [x] Run `node --test test/desktop-mux.test.mjs` and review invariants.

## 2. Authenticated transport and real backend

Files: create `plugin/host/desktop-proxy.mjs`, `plugin/host/desktop-rpc.mjs`, corresponding tests.

- [x] Implement desktop stdio + native child lifecycle, bounded framing and output queues.
- [x] Add local auxiliary endpoint with private random credential and strict authentication before initialization.
- [x] Verify disconnect, malformed input, backpressure and unexpected backend exit.
- [x] Start one real temporary native backend with two simulated frontends; verify same thread, external turn observation, competing approvals and stop.

## 3. Shared-mode host adapter

Files: modify `plugin/host/codex-host.mjs`, `plugin/host/main.mjs`, and adapter tests.

- [x] Add explicit shared-mode configuration, separate from independent process mode.
- [x] Subscribe without resuming/reconfiguring an already loaded external thread.
- [x] Turn desktop events into active local adapter state and WeChat channel events.
- [x] Keep existing desktop tools and permissions; validate auxiliary approvals against the actual active request.
- [x] Closing the WeChat host must not stop a desktop turn or decline its pending approval.
- [x] Scope media/MCP delivery to an explicitly bound native thread and current turn.

## 4. Windows desktop integration

Files: new launcher and restore scripts under `plugin/scripts/`, docs and tests.

- [x] Verify the installed app accepts the supported CLI override in an isolated desktop instance.
- [x] Preserve the original executable/arguments/environment and non-app-server commands.
- [x] Provide rollback before switching the normal launch path.
- [ ] Verify actual desktop-to-WeChat and WeChat-to-desktop turns and approval choices, plus restart and disconnect.
- [ ] Update parity documentation only with observed evidence, then package, privacy-scan and publish.

The current standalone 0.6 release remains available throughout. Failure of the desktop integration gate must not be reported as full parity.

## Isolated evidence recorded on 2026-12-03

The installed native Codex 0.171 backend was started through the Node proxy with two simulated frontends. Native `fileChange` approvals were completed with the auxiliary client first, the desktop client first (late auxiliary answer suppressed), and the auxiliary client disconnecting while the desktop approval remained pending. Three temporary files had exactly the expected content; no command tool was used. An externally started turn was observed, and the primary client remained usable after auxiliary disconnection.

The fixture suite additionally covers late subscription with cached complete previews, auxiliary request quotas that reserve desktop capacity, a stalled native pipe with an overloaded auxiliary sender, and draining a final 1 MiB native frame before shutdown. Missing cached previews must not be treated as complete file approvals.

The shared host also passed a real native test: a desktop-started turn appeared in the host, its approval was answered through the authenticated local page, and its result was present in host history. Closing the host during a second native approval left that request waiting for the primary client; the primary then accepted it and the expected file was created.

The first real executable-shim handshake exposed buffered small writes before EOF. A live byte-exchange regression reproduced it, and flushing each forwarded input chunk fixed it. The rebuilt Windows executable then completed initialization against the installed native CLI, served matching model lists to both frontends, preserved the primary after auxiliary close, exited with code 0, and removed its private runtime record.

This proves the shared native transport and executable shim, not actual official desktop integration. A separate app process launched with fresh private profile directories stopped at an organization-settings loading error before starting its backend. The error was observed in the application's own dialog; the safety check was not disabled. Only the captured test process tree was stopped. The normal desktop remained untouched. Actual desktop and WeChat channel acceptance remains outstanding.

An inert global stdio MCP probe on the installed native CLI verified two distinct conversations. Native per-call `threadId` and `x-codex-turn-metadata.turn_id` matched their actual thread and turn IDs; no startup `CODEX_THREAD_ID` was present. This supports a centrally bound desktop MCP bridge without model-supplied identity, but does not prove that an existing desktop tool catalog has reloaded it.

The subsequent real-model shared MCP test completed two native one-time tool approvals, asked a two-choice question, received choice B through the authenticated page, and invoked `wechat_send_file` with correct native thread attribution. The existing host froze the project file and the isolated transport captured its exact content. This test did not upload the file to WeChat; actual channel acceptance remains a separate gate. Per-call cancellation now aborts a pending question without cancelling the native turn or another waiter sharing the same call.

Real native child testing exposed a protocol-version gap: installed CLI 0.171 emits `subAgentActivity` with `agentThreadId`, whereas the legacy fixture path used `collabAgentToolCall`. Support must verify the child's native `source.subAgent.thread_spawn.parent_thread_id` before transferring its events or approvals. Passing legacy fixture tests does not satisfy that real child gate.

After adding authoritative child-source validation, the real installed CLI completed a parent-managed child task. Exactly one child was spawned; its native source and optional parentThreadId both matched the active parent. The child's native file-change approval appeared under the correct root chat in the authenticated local page. One-time approval produced exactly the expected Chinese file content, with no shell tool invocation. This verifies the shared child bridge against the actual protocol; it does not yet prove delivery through the live WeChat channel. The combined host suite passed 231 tests after this change.

A separate real cancellation probe showed that interrupting the parent alone leaves its child waiting for approval. The explicit shared cancellation path was changed to interrupt verified active descendants before the selected root. Repeating the probe ended the child's native turn as `interrupted`, left the target file absent, and used no shell. Detach and ordinary component shutdown still do not interrupt desktop tasks.

The reconnect facade passed a real native approval-in-flight test: the auxiliary socket was deliberately disconnected, the same page and agent reconnected at generation 2, the pending approval reappeared, and the expected file was created after acceptance. Closing the host during a second pending approval still left the primary client able to answer. Reconnect tests also cover an assistant item completing while offline and new notifications taking precedence over a stale snapshot.

Live WeChat acceptance then selected a temporary project and chat using Chinese management phrases, enabled following, and received a primary-client-started native file-change approval. An explicit WeChat answer created the exact expected file. A second WeChat tool approval sent the report as a real file card; the final text arrived. A follow-up from WeChat correctly named both files without tools and completed on the same native thread. The background harness remained live after both turns with no recorded fatal error. The primary client here was a protocol harness, not the official desktop window. An earlier foreground harness exited unexpectedly after file delivery; its cause is not established, and its missing final reply was not counted as a pass.

The current combined host suite passed 252 tests; the vendored suite passed 259 tests. Windows launcher tests include default PowerShell 5 invocation, exact native-child timeout termination, private configuration ownership and restoration. The real private desktop shim has been prepared, but no global MCP registration, normal desktop relaunch, or permanent shared-mode switch has yet been performed.

The integrated review additionally found and fixed an un-awaited WeChat stop call and false successful stop responses while disconnected. The fixed runtime-file configuration now uses the same reconnect facade as directory discovery. The resulting host suite passed 256 tests, with 259 upstream tests still passing. Launcher ownership now compares exact UTC timestamps across PowerShell 5 and 7.

## Remaining full-parity work

- [x] Complete actual official desktop-window activation and bidirectional UI acceptance. The shim startup-config routing bug is fixed without bypassing native policy checks; a synthetic phrase was recalled across the real desktop and WeChat on the same native chat.
- [x] Enable explicit WeChat model, reasoning-effort, and permission changes in shared mode. Native settings confirmation and race fences are implemented. Desktop effort display was verified. The desktop permission picker has its own persisted preference and may override the native setting on its next submission; the UI is not claimed to synchronize.
- [x] Complete actual desktop project registration and chat-to-project identity acceptance.
- [ ] Reconcile the final capability matrix against the vendored dsh-wechat behavior contract, then package and publish the verified result. The current development branch is not a claim of full parity.

## Official desktop follow-up evidence

The organization-settings error was traced to our shim, not an account or policy failure. The official app invokes `app-server --print-startup-config` as a one-shot command with closed stdin. Routing that through the live proxy terminated the policy read. A failing Windows regression reproduced the misclassification; native passthrough fixed it. Both the original native executable and the rebuilt shim then returned valid startup configuration, without bypassing policy validation.

The official desktop also became usable before sending the standalone `initialized` notification expected by the fixture client. Auxiliary readiness now accepts a successful matched primary response to a request issued after a successful initialize response. Requests sent before the handshake, errors and unmatched replies cannot establish readiness; the proxy does not fabricate a notification. The restarted official app accepted an auxiliary connection.

In a separate official desktop window, a new chat remembered a synthetic test phrase. WeChat selected that exact native chat and correctly recalled the phrase. The WeChat question and answer appeared in the desktop conversation. Changing reasoning effort to `low` through WeChat changed the desktop model control to its light-effort label; `high` was restored. Native model connections retried before returning; this was observed rather than counted as immediate response latency.

Shared settings now await a fresh matching native settings notification as well as successful acknowledgment, with disconnect, competing-update and stale-response fences. Permission presets use the installed native built-in profile identifiers. A native probe verified read-only and workspace profiles and their effective sandbox settings. WeChat correctly confirmed the read-only profile after the fix. The current desktop permission picker still showed its previous full-access label; that UI mismatch remains under investigation and is not counted as permission-picker synchronization.

The resulting full host suite passed 274 tests. Global desktop MCP registration was installed using the owned-entry launcher path; its private recovery record is retained.

Actual official desktop file acceptance then passed: the same native file-change approval was visible in the desktop and WeChat, one-time approval created the exact synthetic test file, and a separately approved native MCP call delivered it as a 40-byte WeChat file card. The native event stream contained completed fileChange and wechat_send_file calls and no shell command. A subsequent native Codex desktop list_projects call from WeChat identified both existing test/user project names correctly.

Project registration now uses the official desktop --open-project entry point rather than directly writing sidebar state. The host awaits native project identity, rejects duplicate-root ambiguity, and includes projectId when starting a new shared chat. Registration failure leaves no chat or lingering provisioning slot. Transport metadata preserves the desktop executable and selected profile. Real testing found that the desktop removes CODEX_ELECTRON_USER_DATA_PATH from its child environment; a separately preserved launcher value fixes wrong-window routing. The mistaken new-folder prompt was cancelled without granting trust.

The corrected live WeChat test registered a synthetic empty subdirectory of the existing test project. The official confirmation appeared in the intended isolated desktop. After confirmation, its sidebar showed the new project and WeChat returned registration success. A subsequent WeChat message started a native chat whose projectId matched that project; both WeChat and the official desktop displayed the exact expected answer. The model connection retried and took 1 minute 54 seconds; this latency is not attributed to project routing. Independent code review reproduced a reconnect during registration-to-chat handoff; a generation/epoch fence and failing-then-passing regression now prevent that request from being sent to a replacement connection.

Checkpoint verification: 288 host tests, 259 vendored upstream tests, Windows PowerShell 5 shim/bridge/tools checks, and PowerShell 5 plus 7 launcher checks passed. A targeted changed-file privacy scan found no known local account paths, identifiers or credential patterns. The original WeChat chat binding and independent production host were restored; only the isolated test desktop was closed. Permanent shared-mode deployment and a new release package remain outstanding.

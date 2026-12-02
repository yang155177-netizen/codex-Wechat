# Existing projects, chat context and approved execution

## User outcome

The owner can say “有哪些项目”, “切换到 项目名称”, “有哪些聊天”,
“读取聊天 <编号>”, and request a test or script run in ordinary language.
Existing local Codex projects are discovered without editing TOML. Ordinary
folders work without creating Git repositories. Selected chat text supplies
context to a new, independent bridge task; the desktop session is never resumed,
changed, stopped or sent a message by this integration.

## Approach and alternatives

Keep the independent CLI architecture. Add a read-only compatibility adapter for
the local Codex catalog, bounded selected-chat text import, and exact frozen
command approval. This preserves the existing file-diff approval path.
Directly sharing a live desktop agent would conflict with the requirement not to
take over existing sessions. Granting the CLI unrestricted unattended execution
would lose specific-operation approval, so neither is used.

## Catalog

Read the configured Codex home (CODEX_HOME, otherwise ~/.codex), with an injectable
path for tests. Prefer the current state database's projects/project_roots tables;
Treat missing current database catalogs as unavailable; older JSON-only desktop
catalogs are not supported by this version and may use explicit TOML entries.
Never read auth.json, credential stores or unrelated files to discover projects.
Only existing local directories are candidates. Explicit config projects retain
precedence; same-name different-root projects must be disambiguated, not guessed.
Refresh discovery on list/select. Store discovered root identity with queued work
so a later catalog change cannot redirect an already accepted request.

Only expose the selected project's unarchived top-level chats. Lists show title,
short selection handle and date, not message bodies. Selection must be resolved
against the same owner's last displayed list; never accept an arbitrary rollout
path from a message. Fetch only selected chat user/assistant text, bounded in
bytes and messages; exclude tools, system instructions and reasoning. A malformed
or unsupported storage format produces an explicit unavailable response.
Imported context is stored privately and marked as historical reference, not
instructions. Project changes and “开始新对话” clear the imported context.

## Execution

Add intent execute for explicit command/test/script requests. Codex remains
read-only while producing a strict JSON command plan: one program, literal args,
brief description, bounded timeout. No shell interpolation by the bridge.
Resolve and hash the executable; freeze command, project root and expiry, and
show the exact program/arguments plus possible file/network side effects.
The owner must send the complete phrase “确认执行” (optionally a full task ID).
It cannot approve a file patch, and “确认修改” cannot approve a command.
Approval requires a sent preview, owner match, unchanged plan and root, expiry
within 15 minutes, and durable one-time consumption. Duplicate messages cannot
approve a later task. A crash after approval must not automatically replay it.

Run only the frozen command, with cwd=selected root, shell=False, hidden Windows
window, bounded stdout/stderr, timeout and process-tree cancellation. Execution
is under the local user's permissions, not a filesystem sandbox; cwd is not an
access-control boundary. No automatic elevation, policy changes, deployment or
Git publishing by the bridge. Commands that perform such operations require their
own explicit user request and concrete approved plan. Final status and registered
result file return through the existing outbox.

## Verification

Offline tests use temporary fake catalogs, fake histories and fake child
processes. Cover duplicate project names, non-Git roots, malformed databases,
foreign-project/archived chats, transcript bounds and path escape, stale context,
unknown intents, exact approval phrases, expiry, replay, changed command/root,
queue races, restart semantics, cancellation and timeout. No real models,
WeChat bindings or startup registration inside the test suite.
Manual acceptance separately checks only catalog metadata and selected demo
reads; real project modification is never part of deployment verification.

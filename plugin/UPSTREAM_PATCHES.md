# dsh-wechat local compatibility patches

Vendored upstream: https://github.com/zgat/dsh-wechat

Base commit: `e6528539643f9e6959d4fd94d5d75d2f339298f0` (package version 0.3.15).
The upstream MIT license and copyright notice remain in
`vendor/dsh-wechat/LICENSE`. These edits are local changes, not claims about
upstream behavior or endorsement.

## `lib/store.js` and `lib/retry.js`

- Serialize account updates and persist a replacement before switching the
  in-memory credential. Exclude environment tokens from multi-bot snapshots.
- Extend bounded Windows retries on file sharing errors. The rebind test waits
  for the replacement receiver to start before checking the committed file.
  Extra tests cover failed writes, overlapping account changes and retry limits.

## `lib/index.js`

- Define the media URL callback at plugin scope and assign it only after the
  authenticated route is registered, respecting `media.serveInbound`. This
  fixes the undefined `cardMediaUrl` reference when inbound media is rendered.
- Return the shutdown promise from the effect disposer, so the embedding host
  can await channels stopping and the final store flush.
- Require every expected interaction text chunk to have been sent before the
  interaction delivery callback succeeds. Partial delivery delegates to the
  original client and does not open a WeChat approval window.
- Complete asynchronous bridge initialization before publishing HTTP routes and
  hoist the login/start helpers. An immediate add-bot request previously raced
  the `startLogin` declaration, rejecting without completing the response. The
  deterministic `test/boot-readiness.test.mjs` exercises the registration boundary.

## `lib/commands.js`

- Add exact Chinese management phrases for projects, chats, status, cancellation,
  new chats, following, models, settings, reasoning and permission presets.
- Keep slash-command parsing and existing handlers. Matching is anchored to the
  whole message; quoted requests, prose containing keywords, multiline/chained
  instructions and model/permission parameters with extra prose are not parsed
  as natural management commands.
- The natural permission alias takes one preset token. It cannot supply the
  full-access confirmation word. The upstream explicit
  `/permission danger-full-access confirm` and owner checks remain unchanged.
- `lib/bridge.js` resolves an exact displayed chat title as well as the existing
  index or ID. Duplicate titles are refused before any binding changes, so
  `继续聊天 <title>` has the same semantics advertised by the local parser.

## Verification

`test/vendor-integration.test.mjs` starts the actual plugin with temporary state,
no login, fake services and forbidden network access. It exercises registered
routes/tools, media linking, awaited shutdown, natural aliases, ordinary-message
boundaries, slash compatibility and full-access confirmation. The unchanged
upstream test suite remains available for regression checks.

## Windows portability

- `lib/bridge.js`: expand a leading `~/` or `~\` using native path joining,
  including mixed separators in the suffix. Raw string substitution previously
  produced a mixed Windows/POSIX path and failed the existing portability test.
- Workspace integration fixtures use an existing native temporary directory,
  quote it in commands, and compare native path strings. Four cases assumed
  `/tmp` existed on every machine, causing actual directory checks to fail on
  Windows. State-path and macOS plist helper assertions likewise use `path.join`;
  this does not add macOS launchd support to Windows.
- The source safety scan compares native relative paths, so it finds
  `lib/index.js` on Windows instead of dereferencing an absent scan result.
- The credential persistence test keeps mode 0600 assertions on POSIX. Windows
  mode bits cannot represent ACL isolation; that platform checks file access and
  the embedding host is responsible for protecting the private state directory
  before plugin load. Host ACL integration tests provide the actual Windows
  security check. No subprocess capability is added to vendored runtime code.

## Trusted attachment metadata

- `lib/bridge.js` passes the downloaded file metadata alongside the prompt to
  `createTextUserMessage` in `lib/harness.js`.
- The message's optional `attachments` array copies only `path`, `name`, `size`
  and `type` scalar fields from valid download records. The array and each record
  are frozen with the rest of the message. No paths are inferred from user text.
- This metadata is provenance, not permission to open an arbitrary path. The
  embedding host validates the download directory, real path and content limits
  before converting supported images to native model input.

## Existing chat continuity

- `lib/bridge.js` preserves the original binding when resuming a selected chat
  fails. Busy, unavailable and unexpected failures all return an explicit error
  instead of silently creating a new conversation. Structured host error codes
  are retained for callers.
- Binding an already-live web agent registers the WeChat channel brief on that
  agent's context. A weak set prevents duplicate registration across repeated
  messages while leaving unrelated web chats untouched.
- An optional `backendCapabilities.settingsManagedByDesktop` service marks
  shared native sessions. Their settings/status/welcome do not claim local
  permission, model or reasoning choices are applied. Unsupported setters fail
  before changing saved preferences. Hosts without this capability retain the
  existing behavior.
- In shared mode, validate a cached bridge handle against the host agent registry.
  If a native thread has closed, reacquire it through normal resume/subscription
  instead of repeatedly sending to a detached handle. A real bridge/host regression
  covers the closure and next-message path.

## Codex management wording

- Error messages, archived-chat notices, recaps and settings identify Codex as
  the executor. When embedded in this host, login help points to its local
  management page instead of the upstream DSH command-line launcher.

- The fork's command help, project/chat/model lists and status labels use plain
  Chinese and lead with natural phrases such as `有哪些项目`, `切换到 名称`,
  `继续聊天 序号` and `开始新对话`. Slash commands remain compatible; full-access
  confirmation still requires the exact existing slash command.
- `配置项目，名称` and `配置项目 名称` switch one project. Quoted, multiline,
  punctuated chains and explicit follow-on actions are not management commands.
- Follow notifications describe only the shared component webpage/WeChat
  session, without claiming access to another desktop client's live turns.
- Affected upstream copy assertions are updated to the fork's visible wording.
- `lib/onboarding.js` introduces the Codex component in a short first-contact
  welcome, leads with natural project/chat/status phrases, and tells the user to
  inspect the full preview before a standalone `允许`, `拒绝` or `取消` reply.
  Casual `好` and `ok` are explicitly excluded from approval. It does not claim
  to control another desktop client's live conversation.

## `lib/approval.js`

- Intentionally tighten approvals to complete `允许`, `批准`, `确认执行`,
  `确认修改`, `allow` or `approve`. Casual acknowledgements, numeric option 1,
  punctuation, quotes and slash prefixes no longer grant approval. Explicit
  refusal/cancellation aliases and question option parsing remain available.
- Approval records cannot accept an answer until the preview send promise
  succeeds. Early explicit control replies are consumed without settling the
  request; a fresh reply is required. Failed delivery delegates to the original
  client. `isWaiting` reports approval readiness only after delivery.
- Corresponding upstream approval expectations are updated as an intentional
  local security change; no test is skipped.

## Shared desktop follow notifications

The follow confirmation now describes the selected backend mode. When attached to
the desktop proxy it includes that desktop's same-chat work and approvals; the
independent mode retains its existing scope notice.

## Shared settings and desktop projects

- `lib/bridge.js` uses the host's shared-settings service for the currently
  selected desktop chat. Model, effort and permission changes require successful
  native acknowledgment and a matching fresh settings event. Independent defaults
  retain their previous behavior. Existing owner/full-access confirmation checks
  remain in place.
- The permission reply distinguishes native settings for the next WeChat turn
  from the desktop permission picker's separately persisted preference. Desktop
  submission can override that setting; the fork does not claim picker sync.
- `lib/commands.js` accepts `添加项目 "完整目录"` through the existing awaited
  workspace-add handler. Shared host registration uses the official desktop
  project-opening entry point and waits for native project identity; no private
  local registration is presented as desktop success.

## Reloadable plugin lifecycle

- `apply` returns explicit readiness and idle/quiesce/resume methods. Existing
  callers may ignore the result. The host-only `startPaused` runtime option
  prepares routes, tools, following subscriptions and per-bot transports before
  accepting inbound messages; it is not a persisted WeChat option.
- Bridge activity includes final answer delivery and the following state save,
  rather than treating removal from the turn queue as completion. Management,
  login and interaction operations participate in the idle check.
- Quiescence stops and recreates polling channels if new work races the stop.
  Existing cursor/deduplication behavior preserves the rest of an interrupted
  batch. Cleanup awaits local effects, outbound work and state persistence.
- Follow restoration uses only the persisted session identity. It skips archived
  sessions and never creates a replacement conversation as a reload side effect.
  Shared startup while the desktop is offline keeps WeChat and the local page
  available. A later backend-ready event restores subscriptions; missing chats
  produce visible errors without changing bindings or blocking healthy chats.

## 0.7 – file delivery

- The host-only file delivery hook binds the initiating session and destination
  before approval. The model cannot supply the hook or the expected digest.
- The bridge checks the binding and cancellation before queued sends, between
  upload steps and before the final message. The uploader verifies the SHA-256
  of the bytes it encrypts against the prepared snapshot.
- Private paths stay blocked. Files outside the project and received media
  require a separate one-time grant. An upload already accepted by the server
  cannot be recalled by cancelling the remaining steps.

## 0.8 – Codex navigation and turn ownership

- The Codex host injects a per-bridge navigation adapter. Standalone upstream
  hosts keep their own command handlers. Project and chat selections are local,
  scoped to the last fully sent list, and revalidated before dispatch.
- The store writes a binding transition atomically. Switching active targets is
  refused. A failed write keeps the old target. A different target clears follow.
- Inbound direct text is separated from replies with quoted or attached content.
  Delivery failures invalidate menus. Only tracked turns emit WeChat progress.
  Dropped queue entries release their own pending prompts and typing timers.
- The command help and welcome text describe combined project selection and
  chat listing. See `plugin/test/wechat-navigation.test.mjs` for integration tests.
- In 0.8.1 the bridge shows how many later WeChat messages are waiting when
  a tool starts. The Codex host omits command arguments from progress events.

## 0.9 – Phone controls and installation

- The Codex adapter presents short titles, local update dates, compact status,
  scoped attachment batches and verified access presets. Full access requires
  a recent owner warning even for the legacy slash confirmation.
- The interaction router keeps the original native parameters with the live
  request. The phone and local page show a readable description of every field.
- Media downloads use unique names, exclusive creation and owner-only mode.
  The side-effect test checks both exclusive creation and the private file mode.
- Windows setup stages a fixed list of runtime files, installs locked packages
  and requests an idle-only shutdown before changing managed releases.

## 0.9.1 — Shared project identity and session recovery

- `lib/bridge.js` forwards the selected native project ID for both creation and resume, verifies the follow target, and preserves the chat when the original client holds the writer lock.
- `lib/store.js` can add an explicit identity to a legacy path selection without resetting the current chat, follow state or recap.

## 0.9.2 — Project file delivery

- `lib/bridge.js` pins the owner, bot credentials and client for host-managed
  file delivery. Only direct text can select a file or confirm delivery.
- `lib/bridge.js` redacts one-time file codes in outbound message previews.
- `lib/onboarding.js` includes an example for requesting an existing file.
  Matching, discovery and single-use confirmation live in the host.

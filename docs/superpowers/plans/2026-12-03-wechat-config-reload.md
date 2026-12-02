# WeChat Configuration Reload Implementation Plan

> Use the executing-plans workflow. The user has authorized implementation,
> testing and publication; keep the existing bot usable during development.

**Goal:** Apply WeChat configuration changes without restarting the Codex host or
losing an active approval, task, final answer, or delivery.

**Architecture:** A disposable plugin scope, explicit activity/drain tracking,
and a serialized file-change coordinator preserve the existing backend and page.
See [design](../specs/2026-12-03-wechat-config-reload-design.md).

**Tech Stack:** Node.js 24, existing lifecycle host and vendored dsh-wechat.

## 1. Configuration correctness

- [x] Reproduce and fix `wechat.enabled:false` waiting for nonexistent tools.
- [x] Honor explicit `autoLogin`/`qrInCard`, retaining defaults when omitted.
- [x] Normalize and reject invalid WeChat config before upstream fallback can
  select an unrelated state root. Cover normalization round-trips.
- [x] Run the complete host suite after these changes (291 tests passed).

## 2. Scoped lifecycle and drain contract

Files: `plugin/host/context.mjs` or a focused new scope module; its tests;
`plugin/vendor/dsh-wechat/lib/bridge.js`, `index.js`, and channel lifecycle tests.

- [x] Write failing tests for listener/effect ownership and scoped disposal.
- [x] Add tracked asynchronous activity for inbound, completion/follow, outgoing
  text/file queues, management and login. Do not use retained map size as busy.
- [x] Expose startup readiness and a quiesce/resume transition with a final idle
  recheck. Keep old listeners active until disposal is safe.
- [x] Test delayed delivery, approval arrivals, midbatch cursor preservation and
  resumed polling after a failed quiesce attempt.

## 3. Reload coordinator

Files: new focused reload module/tests; `plugin/host/main.mjs`; status output.

- [x] Watch the explicitly loaded config file with bounded reads and coalescing.
- [x] Validate first; separate restart-required host settings from WeChat changes.
- [x] Defer while busy, stop/drain/recheck, dispose/reapply scope, verify readiness.
- [x] Update custom media root in both host and plugin only at the safe boundary.
- [x] Report pending/error status without exposing secrets; preserve the prior
  configuration on parse errors and recover startup failures where possible.
- [x] Cancel/await reload on shutdown; test repeated reload and resource cleanup.

## 4. Verify and document

- [x] Run host/upstream regressions and independent review of lifecycle races.
- [x] With the real bot idle, change a harmless setting and verify same host PID,
  same backend/page, retained binding, and messages before/after; restore setting.
- [x] Update README/config documentation and upstream patch notice.
- [ ] Privacy-scan, commit and push; retain final full-parity/release audit gate.

## Verified checkpoint — 2026-12-03

- Host suite: **342 passed**. Vendored upstream suite: **259 passed**.
- Independent review found and verified fixes for distinguishing configuration
  generations, recovery after both replacement and rollback startup fail, and
  preserving ingress while the desktop connection is unavailable.
- Native notifications are buffered across the replacement; native approvals and
  MCP calls wait abortably. The count/byte bound fails closed. Connection epochs
  prevent replaying stale observations after reconnect. No action is replayed.
- Actual bound bot: changed the progress option, then restored the exact original
  config bytes. Both revisions became active. Host PID and private page address
  stayed the same; the same native backend remained live; binding/follow hashes
  stayed equal. WeChat status worked before the change; after restoration, a
  natural-language status request reached Codex and its tool-backed reply arrived.
- The authenticated local management page visibly shows the configuration state.
  No credentials, private URLs, conversations or machine paths are stored here.
- The normal bot remains in independent mode. This checkpoint does not finish
  the overall shared-desktop deployment, package/release or full-parity audit.

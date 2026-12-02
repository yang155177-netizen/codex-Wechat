# Desktop access implementation plan

> For agentic workers: use subagent-driven-development for independent modules,
> integrate with focused regression tests and independent review. User already
> requested these additions; continue without repeating feature approval.

**Goal:** Recognize existing desktop projects and chats, support non-Git folders,
and execute only owner-approved frozen commands from WeChat.

**Architecture:** Independent Codex CLI remains read-only for reasoning. A local
read-only catalog adapter supplies projects/context. A separate frozen-command
executor supplies explicitly approved process execution. Dialogue and TaskStore
mediate ownership, durable state and replay protection.

**Tech Stack:** Python, SQLite, Codex CLI, Windows Job Objects, pytest.

## Task 1: Desktop catalog adapter

- [x] Add `src/steerwx/desktop_catalog.py`, `tests/test_desktop_catalog.py`.
- [x] Define `DesktopCatalog(home=None).projects() -> list[dict]` with keys
      id/name/root, `chats(root) -> list[dict]` with id/title/updated, and
      `read_chat(root, chat_id) -> str`. Return no auth or tool data.
- [x] Start with temporary SQLite/JSON fixtures: assert project list ordering,
      no foreign-project chats, bounded user/assistant transcript, reject escaped
      rollout path and unsupported schema. Watch tests fail, then implement.
- [x] Validate the actual local schema read-only, without listing chat bodies.

## Task 2: Frozen command execution

- [x] Add `src/steerwx/execution.py`, `tests/test_execution.py`.
- [x] Define `COMMAND_SCHEMA`, `freeze_command(root, raw) -> dict`,
      `command_preview(plan) -> str`, `validate_command(root, plan) -> None`,
      `run_command(plan, task_dir, cancel_event=None) -> TaskResult`.
- [x] Tests cover invalid schema, NUL/length limits, missing/replaced executable,
      root mismatch, script/interpreter arg visibility, output bounds, timeout,
      nonzero exit, pre-cancel, process-tree cleanup. Use fake children only.
- [x] Reuse existing Windows Job and child environment helpers; never enable
      shell=True or synthesize an elevated process.

## Task 3: Catalog and conversation integration

- [x] Add `desktop_dialogue.py` for local project/chat controls and bounded
      owner-specific selections. Integrate through `Dialogue.handle/prepare`.
- [x] Add optional desktop discovery config with explicit test injection.
      Explicit TOML entries win; duplicate discovered names get stable IDs.
- [x] Add private persisted context/list-selection storage keyed by owner.
      Root and generation changes invalidate context. Snapshot context into
      accepted queued tasks, exclude it from model intent metadata.
- [x] Add `--skip-git-repo-check` for initial and resumed independent CLI runs.
- [x] Add `projects`, `chats`, `chat`, `execute` intents and precise local
      control phrases; model may never output approval actions.

## Task 4: Execution approval lifecycle

- [x] Add awaiting_execution_approval and execution_queued/executing transitions
      separate from file approval. Apply atomic compare-and-set consumption.
- [x] Persist command plan hash, expiry and sent preview. Keep approvals under
      input_lock, bind source receipt to immutable task, and reject wrong-kind
      confirmation, unknown target, expired/changed plan and root.
- [x] FIFO worker prepares commands using read-only model+schema, then freezes
      and previews. Only explicitly approved plans enter execution queue.
      Restart interrupts already approved execution rather than replaying it.
- [x] Keep result artifacts, cancellation and owner-scoped natural notifications.

## Task 5: Documentation and release

- [x] Update README, SECURITY, architecture and troubleshooting with supported
      phrases, local-only catalog limitations and command side effects.
- [x] Run full offline suite and review all changes; resolve every material
      review issue. Build wheel, verify install and privacy before publishing.
- [x] Apply upgrade only while bridge is idle, retain binding/config and backups.
      Verify version, readiness, metadata discovery and non-Git read separately.
      Publish only tracked source and generic docs; never catalog snapshots.

## Validation

Offline suite: 454 passed, 2 skipped (Windows symlink privileges).
Independent reviews approved the catalog boundary and command approval lifecycle.
Manual acceptance verified non-Git reading and command proposal without execution.
Wheel installation, source parity, privacy checks and idle-only local upgrade passed.
Public release is performed from tracked source after this checklist.

# Explicit approval for files outside the project

The user requests whole-computer dsh-wechat workflow parity while preserving local
privacy. Upstream can send ordinary files outside the selected project. The Codex
host currently rejects every such path, so a natural request to return a desktop
document cannot work directly. Implementation and tests are already authorized.

## Behavior

- Project files and received attachments keep their existing transfer behavior.
- An ordinary file elsewhere can be sent after a separate, one-time approval
  through the existing WeChat/local-page approval router. The preview identifies
  the original absolute path, filename, byte count, SHA-256 and destination.
  If `toUserId` is supplied, show that exact target; otherwise say the currently
  bound WeChat conversation. Never infer approval from model output or an earlier
  unrelated approval. Only `allowed-once` authorizes this transfer.
- Freeze the validated bytes before requesting approval, then send that snapshot.
  A later source edit cannot silently change what the owner approved. The native
  turn and tool cancellation signals remain authoritative while waiting and
  immediately before delivery. Do not create a new turn or execute a command.
- Keep credential-name/extension checks, link/junction/ADS/hardlink refusal,
  ordinary-file checks and the configured byte limit. Approval does not bypass
  these checks. Reject own private state, Codex configuration and the private host
  config directory, except explicitly received media. Do not enumerate folders.
- Failed/refused/cancelled transfers never invoke the delivery tool. Remove only
  the newly owned temporary snapshot after the delivery promise settles; cleanup
  must be scoped to that generated outbound directory, never the source.
- A disconnected or unbound WeChat chat cannot silently redirect a transfer.
  Preserve the existing tool's conversation ownership validation. Pending
  approval participates in the host idle boundary, preventing config reload from
  disposing its handler.

## Implementation and acceptance

Use a focused file-preparation module if needed and keep `CodexHost.callTool`
responsible for native turn/initiator ownership. Main supplies private roots and
the already synchronized `media.maxOutboundBytes` limit. The UI is the existing
full approval preview, not a new command syntax or persistent folder grant.

Tests use fake delivery and temporary roots: refusal sends nothing; only explicit
one-time acceptance sends the frozen bytes; source change during approval does
not change delivery; cancellation/turn replacement blocks delivery; targets are
shown accurately; credentials/private roots remain denied; cleanup never touches
the source; configured limits and in-project regression behavior remain valid.
Live acceptance, if needed, uses one synthetic non-sensitive file in a named
test directory outside the selected project and the already bound own bot.

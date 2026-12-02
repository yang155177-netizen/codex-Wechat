# WeChat configuration reload

The full-parity objective includes the upstream configuration behavior documented
in the vendored README and `docs/design.md`: configuration changes reapply the
plugin, while code upgrades require restarting the host. Implementation and local
testing are already authorized by the user; this design does not introduce a new
approval gate.

## Choice

Use a plugin lifecycle scope plus a serialized reload coordinator. Replacing the
whole host would interrupt independent Codex tasks and change the page address.
Mutating a shared config object alone would miss captured settings, media paths,
and routes such as `qrInCard`. Reapplying only the plugin follows upstream behavior
while keeping the native backend and local host alive.

## Boundary and state

- Validate a bounded config file before touching the running plugin. Invalid JSON
  or invalid WeChat options retain the old plugin and show a concise local error.
  Never let upstream validation fallback choose an unrelated default state root.
- Host process settings (backend selection, executable, native home, state root,
  port) remain restart-required. WeChat settings are the reloadable subset.
- Keep the host-owned WeChat credential/state root fixed. A changed media directory
  must be validated and protected and updated in both plugin and host image
  validation at the same idle boundary; changing only one side is invalid.
- A scope owns plugin listeners and effects. Disposing it must await channel stop,
  tool/route removal, bridge handle disposal, and store flush, but must not close
  the host, native backend, or unrelated tools.
- Explicit `enabled:false`, `autoLogin`, and `qrInCard` are honored. Omitted values
  retain the component defaults (`autoLogin:false`, `qrInCard:true`).

## Safe transition

File changes are coalesced; only the latest validated requested configuration is
eligible. The coordinator waits for an actual idle boundary, not merely an empty
native turn list. Busy includes provisioning/resume, queued turns, approvals,
questions, plugin management/login operations, inbound handlers, and unfinished
outbound delivery or state persistence.

Bridge queue maps currently retain settled promise tails, so their size is not a
busy signal. Final completion removes the pending turn before delivering its
answer. Track the lifetime of these asynchronous operations explicitly, including
fire-and-forget completion/follow handlers, and remove activity in `finally`.

At an apparent idle boundary, stop ingress and fence new mutating management calls,
then drain current inbound handlers and outgoing operations. Keep old listeners
alive while checking. If the recheck finds new work, resume polling under the old
configuration and defer again; leaving polling stopped would prevent WeChat from
answering an approval. Channels have one-shot abort controllers and must be
recreated when resumed. Unprocessed poll-batch messages retain the old cursor and
are handled by the existing deduplication rules.

Once the boundary is confirmed, dispose the old scope, apply the new scope, and
wait for explicit startup readiness. Do not infer readiness from a tool that may
belong to the old instance. Startup failure must be visible; restore the prior
validated configuration where possible without replaying tasks or messages.

Closing the host cancels the watcher/coordinator and awaits any transition before
ordinary cleanup. No reload may run after close. Settings status exposes active,
pending, and failed generations without tokens or raw configuration contents.

## Verification

Use fake networks/models and temporary config/state roots. Cover: disabled startup;
explicit defaults; invalid configuration; delayed final delivery; pending approval;
ingress race; midbatch pause; management/login in flight; repeated reload without
listener/route/tool leaks; config coalescing; media-root alignment; failure recovery;
and shutdown during reload. Then exercise one harmless actual config change with
the existing bot idle, verify the same host PID/backend/page and restored binding,
and restore the original setting.

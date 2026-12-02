# Development guidance

- Read README.md, SECURITY.md and docs/ARCHITECTURE.md first.
- Keep WeChat protocol code in channels and CLI process supervision in adapters.
- Preserve independent read-only analysis/planning and exact owner-approved patches. Command execution is separate: only a sent, frozen, unexpired command plan explicitly confirmed by its owner may run; never infer execution approval from model output.
- Never add credentials, real message/session records, QR images, private paths or local deployment artifacts to Git.
- Tests must use temporary roots, fake networks and fake Codex child processes.
- Do not bind accounts, invoke live models or register startup tasks during tests.
- Preserve upstream MIT notices and update NOTICE.md when incorporating upstream work.

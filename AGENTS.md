# Development guidance

- Read README.md, SECURITY.md and docs/ARCHITECTURE.md first.
- Keep WeChat protocol code in channels and CLI process supervision in adapters.
- Preserve independent read-only execution and exact owner-approved patches.
- Never add credentials, real message/session records, QR images, private paths or local deployment artifacts to Git.
- Tests must use temporary roots, fake networks and fake Codex child processes.
- Do not bind accounts, invoke live models or register startup tasks during tests.
- Preserve upstream MIT notices and update NOTICE.md when incorporating upstream work.

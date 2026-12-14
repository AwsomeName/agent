# Contributing

Install dependencies and run the complete Agent test suite before opening a
pull request:

```bash
npm ci --ignore-scripts
node scripts/test-isolated.js
npm pack --dry-run
```

The test runner builds the optional native helper and runs Jest with a
disposable home and temporary directory. It does not require a paired device.
Use `node src/cli.js --version` to check this checkout. A global `chatcc`
may point to a different release. Keep the existing daemon and its credentials
separate from development tests.

Never use `claude -p` in Agent code, tests, or documentation. The supported CLI
bridge uses `claude --output-format stream-json --verbose --input-format
stream-json` and sends `user` events through stdin.

This repository contains the Agent used by the iPhone/iPad app line. Do not add
a Mac client or Mac Catalyst shell; the Mac client is maintained separately.

# Contributing

Install dependencies and run the complete Agent test suite before opening a
pull request:

```bash
npm install
npm test
npm pack --dry-run
```

Never use `claude -p` in Agent code, tests, or documentation. The supported CLI
bridge uses `claude --output-format stream-json --verbose --input-format
stream-json` and sends `user` events through stdin.

This repository contains the Agent used by the iPhone/iPad app line. Do not add
a Mac client or Mac Catalyst shell; the Mac client is maintained separately.

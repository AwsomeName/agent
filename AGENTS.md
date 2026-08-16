# Agent Repository Rules

- Never use `claude -p` or Claude Code print mode.
- Use `claude --output-format stream-json --verbose --input-format stream-json`
  and send prompts through stdin as stream-json `user` events.
- Keep Agent code, tests, and public documentation aligned.
- Preserve long-running work: monitor and inform instead of adding hidden
  hard-kill timeouts for slow or quiet tasks.
- `node-pty` is optional. Missing PTY support must not prevent Agent install,
  pairing, chat, sessions, file access, or upgrades.
- Do not add Mac client code or Mac Catalyst planning to this repository.


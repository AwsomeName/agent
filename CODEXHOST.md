# Using a local CodexHost

Run CodexHost separately, then select `codexhost` in a CCLink session or set
`CHATCC_RUNTIME=codexhost` to make it the Agent default. Use `chatcc runtimes --json`
to check the adapter status. The Agent does not install or launch CodexHost.

| Channel | Default origin | Environment overrides | Features |
| --- | --- | --- | --- |
| Web | `http://127.0.0.1:4400` | `CHATCC_CODEXHOST_WEB_URL`, `CHATCC_CODEXHOST_WEB_TOKEN` | Incremental replies, one-time approvals, questions, resume and interrupt |
| External HTTP | `http://127.0.0.1:4398` | `CHATCC_CODEXHOST_EXTERNAL_URL`, `CHATCC_CODEXHOST_EXTERNAL_TOKEN` | Final replies, questions, resume and cancel |

Use loopback origins without paths, query parameters or embedded credentials.
The Agent checks the two channels concurrently for up to three seconds.
For Web discovery, the Agent checks `~/.codexhost/web-service-ready.json`
first. If the record is missing or invalid, it checks the legacy path
`~/.codexhost/web/web-service-ready.json`. Only the `address` field supplies
the origin. Web credentials stay in `~/.codexhost/web/` (`auth.json` or
`access-token.json`). External HTTP
uses `~/.codexhost/cli-credentials.json` or an explicit client token with
`~/.codexhost/external-client-endpoint.json`. Keep private files owner-only.
A stored Web token requires the matching ready address. To switch to a different
listener, configure the URL and its own token together. A named External HTTP client needs dispatch access to submit work.

The Agent subscribes before sending a Web turn. Only the matching turn's
new text and pending controls are projected from local snapshots. Large or
secret interactions may require a response in CodexHost. A lost submission
receipt is never retried automatically. External delegation requests the
Codex harness with the `:workspace` permission profile. File and terminal
requests continue to use the Agent's own handlers.

Studio and restricted IM sessions check the reported thread workspace before
resuming. A missing or different directory fails closed. Host policy governs
tool execution. A redacted or incomplete approval must be handled in the Host.
A Web interrupt can arrive before the Host registers a new turn. The Agent
makes up to six attempts within a three-second retry window, using the same
thread and turn IDs. Retries stop when the turn ends or changes. This window
does not limit how long a turn can run.

The External API cancels by thread. The Agent checks the current turn before
cancel and verifies the receipt. Avoid concurrent writers on the same thread
because the Host does not offer an atomic turn-specific cancel on that channel.

## Studio controls

Start `POST /cclink-studio/v1/runtime/session` with `runtime` set to
`codexhost` and `Accept: text/event-stream`. Save `runtime_session_id` for
the next turn. To reply while the stream is active, send
`POST /cclink-studio/v1/runtime/control` with the same authenticated
principal and `runtime:run` scope. Use the event's `session_id` and pass
its `request_id` as `target_request_id`.

| control | Additional fields |
| --- | --- |
| `approve` or `deny` | `tool_use_id` from the approval request |
| `answer` | `tool_use_id` and `answers`, mapping each question text to a string or list of strings |
| `cancel` | None |

Check the returned `ok` and `delivered` flags. Controls expire when the
turn ends or when another CodexHost client resolves the request.

See [Shared CodexHost threads v1](CODEXHOST_THREADS.md) for paired-device project browsing, subscriptions and turn control.

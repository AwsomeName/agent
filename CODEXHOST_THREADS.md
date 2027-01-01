# Shared CodexHost threads v1

Paired phones and tablets can browse and participate in threads in approved
projects, including work started by other clients. CodexHost owns the thread
history, active turns, permissions and pending interactions. Removing a device
revokes its subscriptions and discards its unfinished requests.

Look for `codexhost_threads_v1: true` in `server_meta.capabilities` or a
successful `capability_probe_response.capability_map`. The flag describes the
Agent protocol. The Host can still be offline. Clients without the flag should
keep using their existing sessions. The Agent loads the thread service on
demand, including during project discovery. Missing service code or an
unavailable Host leaves pairing, chat, file access and terminals usable.

Use the existing `workspace_list_request` for projects. Permitted Host
directories join recent projects by real path. With paired devices the Agent
starts one background scan at startup. A list request shares an in-flight scan
and waits up to 150 ms for initial results. Later refreshes can use the completed
scan. The Agent caches discovery results for 30 seconds and does not run a
periodic retry when the Host is unavailable. For thread operations the
Agent resolves the directory again and the service checks thread membership.
A foreign thread and a missing thread both produce `THREAD_NOT_FOUND`.

## Frames

Use an independent v1 envelope with a fresh request UUID per operation.

```json
{"cc_type":"thread_list_request","v":1,"request_id":"00000000-0000-4000-8000-000000000001","part":0,"parts":1,"body":"{\"workspace_path\":\"/work/demo\"}"}
```

Serialize the body object as JSON, split the resulting string on Unicode
code point boundaries and number the parts from zero. Each piece holds at most
6,500 UTF-8 bytes and the complete wire frame must fit 11 KiB. Use at most
16 parts per request and 32 per response or event. Reassemble in index order
before parsing. Ignore duplicate parts. Conflicting counts invalidate a request.
Each device can have eight incomplete requests. Discard incomplete groups
after 60 seconds.

Requests and `thread_response` frames omit `seq`. Every `thread_event` frame,
including a single part or a reset, carries an integer `seq` in the envelope.
All parts of one event message share that value. The 11 KiB limit includes it.
Group event parts by **(`request_id`, `seq`)** before checking part counts or
duplicates. Adjacent messages may have identical part counts and arrive
interleaved. After reassembly, compare the body's `seq` with the envelope's
`seq`. On mismatch discard the message and reopen the thread.

With verified text-field encryption, replace `body` with `body_e2ee` on every
part. Use the existing v2 handshake and directional keys. Join these four
strings with U+001F for the authenticated field context.

1. The exact `cc_type`
2. The exact `request_id`
3. An empty string for the session
4. For `thread_event` use `body:<seq>:<part>/<parts>` with the envelope sequence,
   for example `body:7:0/2`. Requests and responses use `body:<part>/<parts>`,
   for example `body:0/2`.

Changing an encrypted event's outer sequence invalidates authentication.
Discard the failed part. Never retry with a different field context.

Keep paths, titles, text, commands, interactions and error details inside the
body. A verified device sending plaintext gets `ENCRYPTION_REQUIRED`. If the
secure channel cannot send, delivery stops. Devices that have never verified
encryption can use plaintext and should retain the unencrypted connection
warning.

## Requests

Each request gets one logical `thread_response` with its request UUID.
A success has `{"ok":true,"data":{}}`. A failure has
`{"ok":false,"error":{"code":"BAD_REQUEST","message":"Invalid thread request","retryable":false}}`.
The error may include `data`. Ignore unknown optional fields.

In the table, **project** means `workspace_path`, and **thread** means both
`workspace_path` and `thread_id`.

| Request | Body fields | Success data |
| --- | --- | --- |
| `thread_list_request` | project, optional `cursor` and `limit` (default 30, maximum 50) | `threads`, `next_cursor` |
| `thread_open_request` | thread | `thread`, up to five recent `turns`, `history_cursor`, `active_turn_id`, `interactions`, `subscription_id`, `lease_seconds`, `next_seq` |
| `thread_renew_request` | `subscription_id` | `lease_seconds` |
| `thread_close_request` | `subscription_id` | Empty object, including repeated closes |
| `thread_history_request` | thread, `cursor` | Older `turns` in chronological order, `history_cursor` |
| `thread_item_request` | thread, `turn_id`, `item_id`, `offset` | `text`, `offset`, `next_offset`, `length` |
| `thread_options_request` | project | `ais` with readiness, models, permission modes and defaults |
| `thread_send_request` | thread, `client_message_id`, `text`, optional `confirm_takeover` or `new_thread` | `thread_id`, `turn_id`, `delivery` |
| `thread_interrupt_request` | thread, `turn_id` | `turn_id` |
| `thread_respond_request` | thread, `interaction_id`, either `action_id` or `answers` mapping question IDs to string arrays | `interaction_id` |
| `thread_rename_request` | thread, `title` | Updated `thread` |

Follow opaque cursors until null. Lengths and offsets count UTF-16 code units.
In open and history responses **8,000 is a maximum**. A preview may be shorter
or empty even when the original item is under 8,000 units. Check `truncated`
and use `thread_item_request` with the item and turn IDs. Start at zero or the
UTF-16 length of the displayed prefix and follow `next_offset` until null.
The item's `length` remains the full length.

The Agent targets 12 parts by progressively shortening tool output, starting
with older turns. Only the 32-part hard limit can force shorter text in
finished turns. Running assistant text retains its original preview so live
append offsets still match. If item metadata alone is too large, the oldest
tools can be omitted. Affected turns have `summary_only: true`. The thread,
active turn ID, interaction list and history cursor stay available. When a
pending card cannot fit in full, its ID stays in the list with
`answerable: false` and `blocked_reason: "requires_host"`. Handle it on
the computer.

### Sending and control

For a new thread use `thread_id: null` and a `new_thread` object with `ai`,
`model` and `permission_mode`. Null model and mode select Host defaults.
Existing threads keep their permissions. Respect `control` values `full`,
`confirm` and `read_only`. Ask before takeover and only confirm when the user
has checked the other client. Only text is supported. Delivery is `started`
or `steered`. A busy AI that cannot accept steering returns `THREAD_BUSY`.

Use one UUID as `client_message_id` for a logical send. The Agent durably
reserves the ID before submission and shares concurrent duplicates. Only
successes and uncertain outcomes keep the reservation. Repeating a recorded
send with a fresh request UUID returns the original outcome for that device.
Changing the content of a reserved ID returns `BAD_REQUEST`. The
`confirm_takeover` flag is excluded from the content digest. The owner-only
receipt file holds digests, timestamps and outcome identifiers for at least
24 hours. At 4,096 live records it refuses new submissions until space is
available. An unconfirmed reservation returns `OUTCOME_UNKNOWN`. Reopen and
check the user item by message UUID. Never retry an uncertain submission
automatically.

An interrupt receipt acknowledges the targeted turn. Wait for `turn_ended`.
Commands may keep running after interruption. A response receipt acknowledges
delivery only. Use `interactions` to close cards and tool status to display the
decision. Leave requests with `answerable: false` to the computer.

## Handling errors

Confirmed rejections release the message UUID before the response. After
`TAKEOVER_REQUIRED`, ask the user to confirm and resend with the same
`client_message_id`, a fresh request UUID and `confirm_takeover: true`.
For other retryable failures such as `THREAD_BUSY` or `HOST_UNAVAILABLE`,
the user can retry the same message UUID once the condition clears. If
releasing the reservation fails, the Agent returns `OUTCOME_UNKNOWN`.

| Error | Client action |
| --- | --- |
| `HOST_UNAVAILABLE` | Show `data.state` as `not_installed`, `not_running` or `unreachable`. |
| `HOST_UNSUPPORTED`, `UNSUPPORTED` | Check Host capabilities or choose a supported operation. |
| `ENCRYPTION_REQUIRED` | Complete the text-field handshake. |
| `BAD_REQUEST`, `WORKSPACE_DENIED`, `THREAD_NOT_FOUND` | Check fields, framing and project selection. |
| `THREAD_READ_ONLY`, `TAKEOVER_REQUIRED` | Respect the control reason or request explicit confirmation. |
| `THREAD_BUSY`, `TURN_CHANGED`, `TURN_ENDED` | Refresh the turn. Never redirect an interrupt to another turn. |
| `INTERACTION_CLOSED` | Refresh pending interactions. |
| `SUBSCRIPTION_EXPIRED`, `OUTCOME_UNKNOWN` | Reopen and check the snapshot before taking further action. |
| `INTERNAL` | Report a generic operation failure. |

## Subscriptions and recovery

Renew every 45 seconds in the foreground and close on leaving. Each lease lasts
120 seconds. A fifth subscription expires the oldest one for that device.
A `thread_event` uses the subscription UUID as `request_id`. Its body has a
`seq` starting at `next_seq` and an `events` array. Increment once per assembled
message. Apply complete messages in sequence order even when a later message
finishes first. Text appends coalesce for 300 ms and flush before other changes.
Large batches and long appends span consecutive event messages with their
own sequence numbers and UTF-16 offsets. An interaction update is always a
single full replacement.

- `turn_started` and `turn_ended` identify the turn and its timestamps.
- `item` inserts or replaces a whole item by ID. Apply only the unseen suffix
  of overlapping `text_append` events. Some providers deliver text late.
- `interactions` replaces all pending cards. `thread` replaces the thread row.
- `host` reports disconnection. On reconnection or failed event delivery the
  Agent sends `reset`. It retries a failed reset while the lease remains valid.
- Reopen on reset, expiry, an impossible text offset or a sequence gap that
  persists for three seconds. Use the fresh snapshot to recover missed changes.

Completion and pending interactions use the IM provider's offline notification
rules. Push previews contain no conversation text, commands or paths.

## Interoperability

[Shared synthetic vectors](test/fixtures/codexhost-threads-v1-vectors.json)
include plaintext frames, authenticated contexts, fixed directional keys in
hex, base64 nonces and ciphertext, a multipart request, compact snapshots,
a takeover retry with the same message UUID and a timed event sequence.
In `interleaved.arrival`, each pair of zero-based indices selects
`messages[message].frames[part]`. Sequence 2 completes before sequence 1.
The `tampered` case changes only the outer sequence of an encrypted part
and must fail authentication.
Fixed keys and nonces are for tests only.

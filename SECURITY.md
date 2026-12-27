# Security

Please do not report security vulnerabilities in a public issue. Use GitHub's
private vulnerability reporting for this repository and include reproduction
steps, affected versions, and impact.

Security fixes target the latest published Agent version. Older versions may
need to upgrade before receiving a fix.

CCLink Agent runs local coding tools with the permissions of the operating
system user that started it. Pair only clients you trust, and review permission
settings before enabling automatic tool execution.


## Local subscription metadata

`chatcc usage subscriptions [--runtime ID] [--json]` returns JSON. Paired IM
clients can send `usage_subscriptions_request` and receive
`usage_subscriptions_response`. Studio Remote requires `usage:read` for
`GET /cclink-studio/v1/usage/subscriptions`. Both accept an optional `runtime`
filter. Only the Agent chooses the local files and the read deadline.

The version 1 response has `kind: "subscription"` and a `subscriptions` array.
Each entry identifies a runtime, auth mode, source and allowlisted plan when
known. Only an available plan has `queryable: true`. An unavailable plan,
timeout or unsupported runtime has a reason and a null plan. Unrecognized
runtime selectors are never echoed. These cached hints can be stale and do
not establish entitlement, remaining quota, cost or model token usage.

Claude Code checks environment credential presence, then local OAuth
credentials and account metadata. Codex variants share local auth metadata,
including the plan claim when present in a cached ID token. The probe never
starts a runtime, contacts a provider, accesses a keychain, refreshes tokens
or writes to the usage ledger. It returns no credentials or account identifiers.

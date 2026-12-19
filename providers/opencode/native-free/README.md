# native-free

A native Go OpenAI-compatible broker for the OpenCode free tier. It reproduces
the verified official OpenCode 2.5.1 inference envelope and rotates through the
clean-exit pool written by [`providers/opencode/clean-exit`](../clean-exit). It does **not**
run `/usr/bin/opencode`; the request is built and sent by Go.

```
OpenAI client -> 127.0.0.1:8790 -> clean-exit pool -> mihomo ofm-outlet
                                        |
                                        v
                         httpx.BunTransport.DialTLS (Bun ClientHello)
                                        |
                                        v
                    opencode.ai/inference/openai/v1/chat/completions
```

## What is reproduced

- The active official account credential from the OpenCode sqlite database,
  read with the `sqlite3` CLI:
  `SELECT value FROM credential WHERE integration_id='opencode' AND active=1 LIMIT 1;`
  Its JSON `key` is the **raw** `Authorization` value (no `Bearer` prefix).
  The broker fails closed when the row or key is absent and never prints it.
- The official 2.5.1 JSON template (`official-body.json`): the system prompt,
  12 tools, `stream`, `stream_options`, `max_completion_tokens`, and model are
  preserved; the template's user message is replaced with the incoming OpenAI
  messages. The body is gzipped and gets an exact `Content-Length`.
- One raw HTTP/1.1 request, in this exact header order:

  ```
  POST /inference/openai/v1/chat/completions HTTP/1.1
  Authorization
  Content-Encoding: gzip
  Content-Type: application/json
  User-Agent: opencode/latest/2.5.1/cli
  b3
  traceparent
  x-opencode-client: cli
  x-opencode-org-id
  x-opencode-project
  x-opencode-session
  x-opencode-session-id
  x-session-affinity
  x-session-id
  Connection: keep-alive
  Accept: */*
  Host: opencode.ai
  Accept-Encoding: gzip, deflate, br, zstd
  Content-Length
  ```

  There is no `Bearer`, no `x-opencode-request`, and no header added by Go's
  `net/http` writer. `b3`/`traceparent` are freshly minted per request; the
  session and project are official-shaped values.
- `httpx.BunTransport.DialTLS`, so TLS uses the patched Bun ClientHello.

## Session fallback

Live probes showed that a freshly minted canonical session can time out even
with the rest of the envelope exact. The default is therefore the session from
the verified HTTP 200 capture, reused per conversation through an in-memory
affinity map. That map also pins each conversation to the clean exit that
served it, for one hour, so follow-up turns keep the provider-side cache warm
and TTFT stable; the pin is dropped on failure and the session id itself never
changes. A downstream official `x-opencode-session*` header is kept
verbatim. `--session` (or `NATIVE_FREE_SESSION`) selects a different fixed
official id; `--session-template` supports per-conversation variation by
replacing `{{conversation}}` (or `%s`) with a stable Base62 suffix, e.g.
`--session-template 'ses_d8ce1673dffe{{conversation}}'`.

The workspace id defaults to a previously verified value and can be overridden
with `--org-id` or `NATIVE_FREE_ORG_ID`.

## Clean exits

`ofm-outlet` is global mihomo state, so only one exit can be selected at a
time. The broker serializes node selection/rotation with a lease manager and
lets up to `--max-concurrency` (default 4) requests share the selected clean
exit concurrently. Selector rewrites happen only when the active node is
missing, expired, burned, or retired; an in-flight request is never blocked by
another request's upstream exchange. For each request the broker:

1. reads `--clean-pool`, keeps `status == "clean"` entries whose
   `verifiedAt + ttlMs` is still in the future, and excludes nodes burned in
   this process or still inside a persisted 429 cooldown;
2. reuses the active node lease while it is valid and below
   `--max-concurrency`, otherwise `PUT /proxies/ofm-outlet {"name":"<node>"}`
   on the mihomo controller, waits until the selector reports the node, and
   lets new connections settle;
3. sends the request over a fresh proxied TLS connection;
4. on HTTP 429, separates **quota exhaustion** from **rate limiting**:
   - quota-exhausted 429 burns the exit for its verification TTL (default 24h, persisted in v2 `quotaUntil`) and rotates;
   - rate-limited 429 applies a temporary cooldown (`Retry-After`, default 5m, max 24h, persisted in `cooldowns`) and rotates; the exit becomes reusable once the cooldown expires;
5. on HTTP 5xx or a transport/malformed-response failure, retires the lease
   and retries another clean node within `--max-attempts`;
6. on HTTP 401/403, reloads the credential once from the SQLite row and retries
   the same request on the same exit; if still rejected it fails closed with a
   clear local JSON error and does **not** burn or rotate the exit;
7. on success, streams SSE to streaming clients. Non-streaming clients get a
   collapsed `chat.completion` JSON when the SSE can be collapsed; otherwise
   the SSE response is forwarded with its headers and status.

Validation is adaptive: refresh/run the clean-exit judge when the pool is
empty/expired or when validated clean exits drop below 10x the number of
concurrently active upstream exchanges. The refill timer calls
`scan.mjs --if-needed`, which exits without touching the controller or network
while the pool is at/above that gate and judges at most `--limit` candidates
below it. Above the margin, reuse the existing pool; re-probing would only
duplicate host IP measurement.

Requests beyond `--max-concurrency` wait in-process. Existing upstream
connections stay pinned to the exit they dialed, so retiring a lease only
prevents new connections from using that node; requests already in flight
drain normally. A separate process that also rewrites `ofm-outlet` (for example
an official-binary provider or the clean-exit judge) can still break node
attribution or produce unexpected 429s; run at most one selector-driving
process per mihomo instance.

### Persisted state

`--state-file <path>` stores the last 429 burn and effective cooldown per node
as JSON, written atomically with mode `0600`. It contains only node names and
timestamps: no credential, proxy password, controller secret, or session id.
At startup the broker loads, merges, and prunes the file: expired cooldowns,
burns older than seven days, and entries for nodes no longer in the clean pool
are dropped. With no `--state-file`, burn/cooldown state lives only in memory
and is forgotten on restart.

The exit IP is not re-probed per request: the clean-exit judge already verified
it, and skipping the probe keeps each upstream attempt to one connection.

## Run

```sh
export MIHOMO_SECRET='...'      # controller secret
export MIHOMO_PROXY='http://user:pass@127.0.0.1:17892'
export NATIVE_FREE_API_KEY='...'  # optional local bearer key

go run ./providers/opencode/native-free \
  --controller http://127.0.0.1:17893 \
  --clean-pool ./clean-exit.json \
  --state-file ~/.local/state/native-free/state.json

# Optional identity overrides; the built-in defaults are the verified values:
#   --org-id <workspace-id>  --session <session-id>
```

Secrets and local API keys are accepted as flags for compatibility but the
environment is safer: they do not appear in the process list or flag help.
Startup and error logs show only scheme+host endpoints and redacted errors,
never the controller secret, proxy password, credential, or API key.

### Endpoints

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/healthz` | Pool readiness: `status`, `ready`, `pool_ok`, `clean_nodes`, `current_node`, `burned`, `cooldowns`, `active_leases` |
| GET | `/metrics` | JSON counters: `requests_total`, `successes_total`, `upstream_429_total`, `node_rotations_total`, `active_leases`, latency totals/average |
| GET | `/v1/models` | OpenAI model list containing `--model` |
| POST | `/v1/chat/completions` | OpenAI chat completions, streaming or buffered |

When `--api-key`/`NATIVE_FREE_API_KEY` is set, `/v1/*` requires
`Authorization: Bearer <key>`; `/healthz` and `/metrics` stay open. A missing or
wrong key returns `401` with `WWW-Authenticate: Bearer`. Errors are JSON
`{"error":{"message","type","request_id"}}`; every response also carries an
`X-Request-Id` header. Request IDs are generated when the client does not
supply a safe one and are included in logs. The completion route accepts only
`POST` (`405` otherwise) and bodies larger than `--max-request-bytes` return
`413`.

### Flags

| Flag | Environment | Default |
| --- | --- | --- |
| `--listen` | | `127.0.0.1:8790` |
| `--controller` | | `http://127.0.0.1:17893` |
| `--secret` | `MIHOMO_SECRET` | empty (no `Authorization` to mihomo) |
| `--proxy` | `MIHOMO_PROXY` | empty (direct; clean exits need the proxy) |
| `--clean-pool` | | `./clean-exit.json` |
| `--credential-db` | | `~/.local/share/opencode/opencode.db` |
| `--org-id` | `NATIVE_FREE_ORG_ID` | verified workspace |
| `--project` | | `c9e1ef862a769cb4d2ee3dcdac80dcaa214897d9` |
| `--body-template` | | `providers/opencode/native-free/official-body.json` |
| `--model` | | `deepseek-v4.1-flash-free` |
| `--model-spec` | `NATIVE_FREE_MODEL_SPECS` | built-in `deepseek-v4.1-flash-free` + `muse-ember-1.1-free` (`<id>=<templatePath>`) |
| `--proxy-file` | `NATIVE_FREE_PROXY_FILE` | empty (optional newline-delimited proxy deck for direct parallel exits) |
| `--session` | `NATIVE_FREE_SESSION` | verified 2.5.1 session |
| `--session-template` | | empty |
| `--api-key` | `NATIVE_FREE_API_KEY` | empty (local auth disabled) |
| `--max-request-bytes` | | `1048576` (1 MiB) |
| `--max-concurrency` | | `4` (range 1–1024) |
| `--state-file` | | empty (memory-only quota burns/cooldowns, v2 JSON with v1 migration) |
| `--max-attempts` | | `3` |
| `--rate-rpm` | | `0` (disabled; set `500` for the 500 RPM profile, range 0–60000) |
| `--rate-burst` | | `20` (range 1–1000) |
| `--timeout` | | `180s` |

`--project` must be 40 lowercase hex characters. A downstream
`x-opencode-project` in that shape overrides it. `--session` and the rendered
`--session-template` must match the official `ses_` layout.

## Observability and load

`/metrics` (JSON) carries `requests_total`, `successes_total`,
`upstream_429_total`, `node_rotations_total`, `active_leases`, and latency
totals/average; `/healthz` adds `ready`, `pool_ok`, `clean_nodes`,
`current_node`, `burned`, and `cooldowns`. Watch error ratio, 429 class split
(both classes burn the exit and record a cooldown; classification stays visible
for quota vs rate), node rotations (a static count means a single-exit
dependency), and `active_leases` vs `--max-concurrency`. Set
`--rate-rpm 500 --rate-burst 20` for the 500 RPM profile; `--rate-rpm 0`
(default) disables local admission pacing, and a request that expires while
waiting on the cap returns local `429` with `Retry-After: 1`.

The reproducible 500 RPM / 10-minute evidence run lives in
`providers/opencode/native-free/bench/cmd/benchlive`:
`go run ./providers/opencode/native-free/bench/cmd/benchlive --help`. The library package
`providers/opencode/native-free/bench` builds deterministic plans/reports; `benchlive` sends
them to a live broker and emits a machine-readable latency/error/TTFT/affinity
report, rejecting scenarios that only ever use one proxy or one upstream. See
`providers/opencode/native-free/bench/live.example.json` for a credential-free config using
`url_env`. Smoke with `--scenario smoke` first; 500 RPM is ~8.34 req/s, so size
concurrency from measured latency.

## Tests

```sh
go test ./providers/opencode/native-free/... ./internal/httpx
```

The tests are offline and deterministic: they cover body templating (system and
tools preserved, user messages replaced, gzip round-trip), exact raw header
order and forbidden headers, credential JSON parsing through a mock sqlite
runner, clean-pool expiry/burned rotation and the 10x threshold, official
session affinity/pinning and expiry, quota-vs-rate 429 classification, SSE
collapse, trace id minting, and secret redaction. The bench harness tests add
scheduling, report, and single-dependency detection. No live request, real
credential, or proxy is used.

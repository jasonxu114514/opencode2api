# native-free operations

Safe operating notes for the `providers/opencode/native-free` broker. This document contains
no credentials, no workspace identifiers, no session identifiers, and no clean
pool entries. Paths and ports are defaults from the binary unless stated.

## What this process is

`native-free` is a local OpenAI-compatible broker for the OpenCode free tier.
It reads the active credential from the local OpenCode database, builds the
official 2.5.1 inference envelope itself, selects one exit through the mihomo
`ofm-outlet` group, and streams the upstream response back. It never runs
`/usr/bin/opencode` and never writes the credential anywhere.

Because it spends a real account's free quota through shared public exits,
treat it as a personal, best-effort tool:

- Using a brokerage/rotation setup and shared exit pools may violate the
  provider's terms and can get the account rate-limited or suspended.
- Do not point it at an account you cannot afford to lose, and do not share the
  account or its credential.
- There is no warranty that upstream behavior stays compatible.

## Topology and ports

```text
OpenAI client -> 127.0.0.1:8790 (native-free)
                     |  PUT /proxies/ofm-outlet
                     v
               mihomo controller 127.0.0.1:17893
                     |  authenticated mixed proxy 127.0.0.1:17892
                     v
               selected clean exit -> opencode.ai
```

| Component | Default |
| --- | --- |
| Broker listen address | `127.0.0.1:8790` |
| mihomo controller | `http://127.0.0.1:17893` |
| mihomo mixed proxy | `http://127.0.0.1:17892` (authenticated in practice) |
| Selector group | `ofm-outlet` (fixed group name) |
| Clean pool | `./clean-exit.json` (otherwise `--clean-pool`) |
| Credential database | `~/.local/share/opencode/opencode.db` |
| Body template | `providers/opencode/native-free/official-body.json` |
| Upstream timeout | `180s` overall per request (`--timeout`); every attempt shares the remaining budget |

`sqlite3` must be on the service `PATH`; the broker shells out to it read-only
for the credential lookup.

## Local-only authentication and exposure

The broker has no TLS and binds loopback by default. There is an **optional
local bearer key**: set `NATIVE_FREE_API_KEY` (preferred) or `--api-key` and
every `/v1/*` request must send `Authorization: Bearer <key>`. When the key is
empty, the only authorization boundary is "can you reach the port".

- With no key, any local process, and any local user on a multi-user host, can
  spend the account quota. Set a key if the host is shared or not fully trusted.
- Even with a key there is no TLS. Never set `--listen 0.0.0.0:8790` or publish
  the port. Do not put it behind a network reverse proxy without adding
  authentication and TLS yourself.
- `/healthz`, `/metrics`, and `/v1/models` do not touch the upstream or spend
  quota. `/healthz` and `/metrics` stay unauthenticated; `/v1/models` and
  `/v1/chat/completions` require the key when one is configured.
- Keep the key in the `0600` environment file, never in argv or this repo.

## Credential, org, project, session

### Credential source

At startup the broker runs, read-only, against the OpenCode SQLite database:

```sql
SELECT value FROM credential WHERE integration_id='opencode' AND active=1 LIMIT 1;
```

The selected row's JSON `key` is used verbatim as the upstream `Authorization`
value (there is no `Bearer` prefix). The broker fails closed when the database,
the active row, the JSON, or the key is missing or malformed.

- The credential is loaded at startup and reloaded **once per request** from the
  same SQLite row after an upstream `401`/`403`; if the row changed, the request
  is retried once with the fresh value before failing closed. If the database
  row is still rejected, re-login with the official client and restart the
  broker. There is no in-process OAuth refresh.
- Never copy the token into this document, a unit file, an environment file
  that could be committed, an issue, or a chat. The broker never logs it.
- Do not run two brokers with different copies of the database if the account
  login is changing underneath them.

### Org and project

`--org-id` (or `NATIVE_FREE_ORG_ID`) populates `x-opencode-org-id`. The binary
ships a built-in verified workspace default so the service starts without extra
identity flags; override it with the workspace id observed in a legitimate
official client request for **your** account if your deployment differs. Keep
the value out of committed files if your policy treats workspace identifiers as
identifying data.

`--project` is a 40-lowercase-hex official-shaped fallback (built-in verified
default). A downstream `x-opencode-project` in that shape overrides it.

### Session bootstrap caveat

A freshly minted canonical session id has been observed to time out even with
the rest of the 2.5.1 envelope exact. The binary's default is the verified
2.5.1 session reused per conversation; you can override it with `--session` or
`NATIVE_FREE_SESSION` using a session minted by the official client, or with
`--session-template` using an official-shaped template. The selected value is
held through an in-memory per-conversation affinity map. This makes the default
startable, but a fallback session is shared identity state: rotate it with your
own official capture when possible and keep it out of committed logs/reports.

- A downstream official `x-opencode-session`/`x-opencode-session-id` header in
  the expected `ses_` layout is kept verbatim.
- `--session` selects one fixed official id. `--session-template` supports
  per-conversation variation by replacing `{{conversation}}` or `%s` with a
  stable Base62 suffix.
- Session tweaking does not fix 401/403/429 responses; the account, workspace,
  and exit IP are the governing factors.
- Treat session ids as internal identifiers: do not commit them or paste them
  into public logs or reports.

### Session affinity (1 hour)

The broker pins each client conversation to the clean exit that served it
successfully, so follow-up turns of the same conversation keep hitting the same
upstream node and its provider-side cache. A pin lives for **one hour**; after
that the next request may re-pin to another clean node without changing the
session id. Affinity is in-memory, keyed by the conversation/session, and
bounded so a busy 500 RPM run cannot grow it without limit; a failed request
drops the pin so retries are free to rotate. A downstream official session
header that is accepted verbatim is also used as the affinity key. Session ids
themselves are never logged or persisted.

## Clean pool

The pool is local state produced by `providers/opencode/clean-exit/judge.mjs`. The broker
does not write or repair it. It re-reads the file on every request and uses only
entries that are:

- `status == "clean"`,
- not past `verifiedAt + ttlMs`,
- not already burned in this broker process,
- with a sane TTL (the broker caps accepted TTLs at 30 days).

Nodes are rotated in a deterministic order derived from the exit IP, so
restarting changes the starting point. A missing or malformed pool, or an
unsupported version, makes chat requests fail with `502` until it is fixed. An
empty pool, or one whose entries are all expired, returns `503`.

### On-demand validation and the 10x threshold

The broker never probes exit IPs itself; the judge already did. The refill
gate is adaptive: run `providers/opencode/clean-exit/scan.mjs --if-needed --active-ips <N>`
when validated clean exits fall below **10x the number of concurrently active
upstream exchanges** (the active lease demand; the scanner also enforces its
own `--limit` floor). Above that 10x margin the scanner exits immediately
without touching the controller or network, so a one-minute timer is cheap;
below the threshold it judges at most `--limit` candidates. This reuses the
validated pool instead of piling full re-scans on top of the existing
ThroneCore/mihomo host consumers (see "Host resource snapshot" below). The
judge still rewrites the global selector, so schedule refills only with the
broker idle/stopped or against a dedicated mihomo instance.

The pool file is `0600` local state: it contains exit IPs, node names, verdict
timestamps, and the probed model — no controller secret or proxy password — but
it should still never be committed or attached to bug reports.

The broker's own burn map and 429 cooldowns are separate state. Pass
`--state-file <path>` (mode `0600`) to persist them across restarts; with no
state file they live only in memory and a restart forgets them. The state file
records node names and cooldown timestamps, never credentials.

### Quota exhaustion vs rate limiting

Both arrive as HTTP `429`. The classifier separates them into distinct
exclusion policies and metrics (`upstream_quota_exhausted_total` vs
`upstream_rate_limited_total`):

| Signal | Meaning | Broker behavior |
| --- | --- | --- |
| Quota exhausted (free allowance/usage message) | The free allowance behind that exit is spent for the current window. | Records a TTL-bounded quota burn (`quotaUntil` = entry TTL or 24h, persisted in v2 state), drops session pins for that node, rotates to the next clean node, and makes the exit reusable once the TTL lapses. |
| Rate limited (`Retry-After`, burst/throttle message, or bare 429) | The exit is temporarily throttled. | Records a temporary cooldown (`Retry-After`, default 5m, max 24h, persisted in `cooldowns`) without quota-burning the node, drops session pins, and rotates; the exit becomes reusable once the cooldown expires. |

Each upstream try consumes one of `--max-attempts` (default 3, range 1–20), so
classification never turns into unbounded retries: when every candidate fails,
the last upstream `429` (status and body) is passed through unchanged. Tests:
`go test ./providers/opencode/native-free -run 'Quota|Rate'`. Legacy v1 state files migrate
their `burned` timestamps into v2 `quotaUntil` (`burnedAt + 24h`) on load.

## One selector writer, one exchange at a time

`ofm-outlet` is global mihomo state. The broker uses a shared node lease: one
selected exit can serve up to `--max-concurrency` exchanges at once (default 4,
range 1–64). A selector rewrite happens only when a new/retired lease is
needed, and a retired lease drains before the next node is selected. There is
no cross-process lock, so the single-writer rule below still applies.

Consequences:

- Requests beyond `--max-concurrency` wait on an in-process semaphore. Raising
  concurrency on one burned exit only produces more 429s; rotate instead of
  raising it.
- `/healthz`, `/metrics`, and `/v1/models` do not take the lease/semaphore and
  stay responsive.
- The 180s context timeout starts before a request waits for the semaphore, so
  a deeply queued request can expire before it reaches the upstream. Once it
  acquires a slot, the remaining budget bounds all its attempts.
- `--max-attempts` (default 3, range 1–20) bounds 429/5xx retries across clean
  nodes, never beyond the number of clean nodes.

### Conflict with a provider on :8788

A separate official-binary free-lane provider is often run on
`127.0.0.1:8788` and also drives the same `ofm-outlet` group. The selector is
last-writer-wins and neither process knows about the other:

- Process A selects node X and starts a request; process B then selects node Y.
  A's connection can actually exit through Y, which may be burned, so a clean
  pool entry produces an unexpected 429.
- The clean-exit judge has the same conflict: it rewrites the selector while
  probing.

Therefore run **at most one selector-driving process per mihomo instance**:

- Stop the `:8788` provider and any rotator/judge before starting the broker.
- Do not send traffic to both `:8788` and `:8790` as if they were independent
  lanes. They are two consumers of one global selector.
- To run both at once, give each its own mihomo instance with its own controller
  and mixed-proxy ports, and accept that they will not share a clean pool or
  exit inventory.
- Refresh the pool with the broker stopped; the judge's writes are atomic, but
  its selector rewrites are not safe during an in-flight broker request.

## Upstream status behavior

| Status seen by client | Meaning and action |
| --- | --- |
| `200` | Success. Streaming clients receive SSE; non-streaming clients get a collapsed `chat.completion` when the SSE can be collapsed. |
| `429` | Two classes, see "Quota exhaustion vs rate limiting": both burn the node and apply a cooldown (the rate-limited class is still bucketed separately for observability); either way the broker rotates to another clean node up to `--max-attempts`, then passes the last upstream 429 body/status through. Burn/cooldown state is in memory unless `--state-file` persists it. |
| `401` | Broker reloads the credential once from the SQLite row and retries the same request on the same exit. If the credential is still rejected or unchanged, the final 401 is passed through unchanged with no exit rotation. Re-login with the official client, confirm the active row, and restart the broker. |
| `403` | Same one-time credential reload/retry as 401, then passed through unchanged with no exit rotation. The account/workspace/session is not allowed for this lane, the org id is wrong, the free lane is disabled, or the provider is enforcing terms. Do not rotate exits; fix identity or stop. |
| `503` | No clean exit is available: the pool is empty/expired, names do not match the selector, or every candidate is burned in this process. Refresh the pool; restart clears the in-memory burn map. |
| `502` | Local transport/pool failure: mihomo controller or proxy unreachable, proxy authentication wrong, pool unreadable/wrong version, or the upstream exchange timed out or was malformed. Check mihomo and the broker log. |
| `400` / `413` | Client request is invalid JSON, has no messages, or exceeds the 1 MiB `--max-request-bytes` cap. |
| other upstream 4xx/5xx | Forwarded with the upstream status and body; the broker only special-cases 429. |

A timeout or connection failure during an attempt is retried on the next clean
node like a transport attempt, but it is reported as `502` once attempts are
exhausted.

## Starting and monitoring

```sh
# Build (the binary is gitignored)
go build -o /tmp/native-free ./providers/opencode/native-free

# Secrets belong in a 0600 environment file, not argv.
cat > ~/.config/native-free/env <<'EOF'
MIHOMO_SECRET=<controller-secret>
MIHOMO_PROXY=http://<proxy-user>:<proxy-password>@127.0.0.1:17892
NATIVE_FREE_ORG_ID=<workspace-id>
NATIVE_FREE_SESSION=<official-session-id>
EOF
chmod 600 ~/.config/native-free/env

/tmp/native-free \
  --listen 127.0.0.1:8790 \
  --controller http://127.0.0.1:17893 \
  --clean-pool ~/.local/state/native-free/clean-exit.json
```

`--secret` and `--proxy` are accepted as flags for compatibility, but flags are
visible in the process list, so prefer `MIHOMO_SECRET` and `MIHOMO_PROXY`.
Add `--rate-rpm 500 --rate-burst 20` when running the 500 RPM profile; default
`--rate-rpm 0` disables local admission pacing.

Smoke checks that do not spend quota:

```sh
curl -fsS http://127.0.0.1:8790/healthz
curl -fsS http://127.0.0.1:8790/v1/models
```

A real `/v1/chat/completions` call spends quota and drives the selector; do it
deliberately, not as a liveness probe. Startup and error logs show only the
scheme and host of the controller/proxy, never the secret or password.

### systemd --user example

`native-free.service.example` in this directory is a starting point. Copy it to
`~/.config/systemd/user/native-free.service`, adjust the placeholder paths, and
create the environment file above with mode `0600`.

```sh
mkdir -p ~/.config/systemd/user ~/.config/native-free ~/.local/state/native-free
chmod 700 ~/.config/native-free
cp providers/opencode/native-free/native-free.service.example \
  ~/.config/systemd/user/native-free.service
# edit the unit and ~/.config/native-free/env first
systemctl --user daemon-reload
systemctl --user enable --now native-free.service
systemctl --user status native-free.service
journalctl --user -u native-free.service -f
```

The unit runs with `ProtectSystem=strict`, `ProtectHome=read-only`, and
`ReadWritePaths` limited to the state directory, so the broker can read the
credential database and repo template but only write its state. It does not
contain secrets; `EnvironmentFile` supplies them.

If the service must keep running after your last session logs out, enable
lingering once: `loginctl enable-linger "$USER"`. Stop any `:8788` provider and
other selector writers before enabling this service (see above).

## Observability and the 500 RPM profile

The broker exposes JSON only; no panel is required. Scrape these every few
seconds during a load run:

```sh
curl -fsS http://127.0.0.1:8790/metrics
curl -fsS http://127.0.0.1:8790/healthz
```

`/metrics` counters include `requests_total`, `successes_total`,
`upstream_429_total`, `node_rotations_total`, `active_leases`, and latency
totals/average. `/healthz` adds `status`, `ready`, `pool_ok`, `clean_nodes`,
`current_node`, `burned`, and `cooldowns`. During a run watch:

- `successes_total / requests_total` (error budget) and the
  `upstream_429_total` delta split into quota vs rate-limited classes for
  observability; both burn the node and record a cooldown (inspect `/healthz`
  `burned`/`cooldowns`);
- `node_rotations_total` — it must move, otherwise one exit is carrying all
  traffic (a single-proxy dependency);
- `active_leases` against `--max-concurrency` (queueing) and pool
  `clean_nodes` (must stay above the 10x margin for the active demand);
- latency total/average plus client-side TTFT and p95 from the harness;
- `/healthz` `needs_refill` (clean usable exits below the 10x active-exit
  target); the clean-exit refill timer example uses the same gate.
- local admission control: with `--rate-rpm 500 --rate-burst 20` the broker's
  token bucket caps chat requests at 500/min (~8.34 req/s) before upstream
  exchange; a request that hits its own timeout while waiting returns a local
  `429` with `Retry-After: 1`. `--rate-rpm 0` (default) disables the cap.

An on-demand refill is scheduled with
`providers/opencode/clean-exit/clean-exit-refill.service.example` and
`clean-exit-refill.timer.example`: every minute the scanner runs
`scan.mjs --if-needed --active-ips <peak>`. It exits without touching the
controller or network while the pool is at or above `10 × active-ips`, and
judges at most `--limit` candidates when below it. Set `ACTIVE_IPS` in an
environment file to the peak number of exits the broker/broker fan-out uses
(not the request count).

For the reproducible 500 RPM / 10-minute evidence run use the load harness in
`providers/opencode/native-free/bench/cmd/benchlive` (see
`go run ./providers/opencode/native-free/bench/cmd/benchlive --help`, config example at
`providers/opencode/native-free/bench/live.example.json`); it emits machine-readable
latency/error/TTFT/affinity reports and rejects runs that only ever touch one
proxy or one upstream. 500 RPM is about 8.34 req/s; budget concurrency from
measured latency (`concurrency ≈ rpm/60 × latency_s`) and keep it under
`--max-concurrency × clean-node count`. Run a short smoke
(`--scenario smoke`) first, then the full 10-minute scenario
(`--scenario 500rpm10m`), and archive only the aggregate report, never raw
logs with request ids.

## Refresh runbook

1. Stop the broker (`systemctl --user stop native-free` or Ctrl-C).
2. Stop the `:8788` provider, rotators, and any concurrent judge.
3. Confirm one mihomo controller and one `ofm-outlet` group are in use.
4. Run `providers/opencode/clean-exit/judge.mjs` for the nodes you intend to admit; it writes
   the pool atomically with mode `0600`.
5. Start the broker and check `/healthz` and `/v1/models`.
6. Send one deliberate chat request and confirm success before restoring load.

## Host resource snapshot

Measured read-only on 2026-12-16 with `providers/opencode/native-free/resource/measure.sh
--check` and `--sample 3` on the broker host:

- 9 egress proxy processes were running; 0 IP probers; 35 network interfaces;
  1 IPv4 default route and 4 IPv6 default routes.
- ThroneCore held 48 threads at 368.1% lifetime CPU in `--check` and 1032.7%
  CPU over the 3-second sample (~10.3 of 16 host cores), the top host consumer.
  Stop it or pin it to idle cores while the keyless broker runs.
- No reusable-IP-pool API was found on this host: only the curated clean-exit
  pool and the configured mihomo nodes exist. Do not add another IP prober or
  egress stack without measured evidence; consolidate existing egress proxies.

## Decision log / blocked decisions

Recorded so future work does not assume a capability that is blocked:

- **Multi-outlet concurrency**: resolved in two ways — per-request
  `X-Native-Proxy` (used by `stablepool`'s `native-opencode` lane) and direct
  multi-proxy pool mode (`--proxy-file` or per-node `proxy` in v2
  `clean-exit.json`), where each client session pins to its own node for 1 hour
  without mutating a global `ofm-outlet` selector. Single-selector `ofm-outlet`
  mode remains available when no per-node proxies are configured.
- **Provider/broker shared-outlet lease**: no cross-process lease or lock
  exists; `:8788` and `:8790` must not share one selector. One selector-driving
  process per mihomo instance, or separate mihomo instances.
- **Session bootstrap**: freshly minted canonical session ids can time out even
  with the exact envelope. Use the built-in verified fallback, `--session`, or
  `--session-template`; automatic minting is not accepted by upstream.
- **Credential refresh**: only a once-per-request reload from the SQLite active
  row on `401`/`403` is supported. There is no in-process OAuth refresh; if the
  row itself is rejected, re-login with the official client.
- **ToS/account risk**: shared public exits and free-quota rotation may violate
  provider terms and get the account rate-limited or suspended. This is an
  operator risk decision, not something code can solve.

## Secrets and repository hygiene

Never commit any of the following:

- the OpenCode credential database or any extracted token,
- the controller secret or proxy password (including a real environment file),
- local clean pool/state files or broker logs,
- the built `native-free` binary.

The repository `.gitignore` covers the built binary, the default
`clean-exit.json`, its atomic temp file, and `native-free*.log`; the existing
global `*.log` rule also covers redirected broker logs. The body template
`providers/opencode/native-free/official-body.json` is source data and must stay tracked.

The broker redacts the credential, controller secret, and proxy password from
its own errors. That is a safety net, not permission to paste raw upstream
bodies or logs into issues: rotate anything that may have leaked and never
transmit secret values.

### Worktree and ownership hygiene

Changes to this tool ship through isolated git worktrees with one writer per
path: broker code/tests, the pool package, the bench harness, and this docs/CI
slice each have a single owner. Do not edit another task's worktree or mix
unrelated changes into one branch. CI (`.github/workflows/checks.yml`) is the
gate: Go vet/build/tests, the native-free and Node tool suites, gofmt, and the
WebUI syntax check run on every push without secrets or live network. Keep
pool/state files, the built binary, and broker logs untracked (`.gitignore`
covers the defaults); `providers/opencode/native-free/official-body.json` is source and
stays tracked.

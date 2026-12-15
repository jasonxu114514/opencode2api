# native-free operations

Safe operating notes for the `tools/native-free` broker. This document contains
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
| Body template | `tools/native-free/official-body.json` |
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

- The credential is loaded **once at startup**. After logging in with the
  official client again, restart the broker so it reads the new active row.
- Never copy the token into this document, a unit file, an environment file
  that could be committed, an issue, or a chat. The broker never logs it.
- Do not run two brokers with different copies of the database if the account
  login is changing underneath them.

### Org and project

`--org-id` populates `x-opencode-org-id`, and must match the workspace of the
account behind the credential. There is no built-in default: pass the workspace
id observed in a legitimate official client request for **your** account. Keep
the value out of committed files if your policy treats workspace identifiers as
identifying data.

`--project` is a 40-lowercase-hex official-shaped fallback. A downstream
`x-opencode-project` in that shape overrides it.

### Session bootstrap caveat

A freshly minted canonical session id has been observed to time out even with
the rest of the 2.5.1 envelope exact. No session id is built in: the operator
must pass `--session` with a session minted by the official client, or
`--session-template` with an official-shaped template. The selected value is
held through an in-memory per-conversation affinity map.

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

The pool is local state produced by `tools/clean-exit/judge.mjs`. The broker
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

The broker never probes exit IPs itself; the judge already did. Run the judge
only when the pool is empty, has expired entries, or validated clean exits fall
below **10x the number of concurrently active upstream exchanges** (the active
lease demand). Above that 10x margin, re-probing buys nothing and only repeats
IP measurement the host already does; reuse the validated pool instead. This
keeps judge runs on demand at the threshold instead of on a timer, which also
avoids piling duplicate measurements on top of the existing ThroneCore/mihomo
resource consumers.

The pool file is `0600` local state: it contains exit IPs, node names, verdict
timestamps, and the probed model — no controller secret or proxy password — but
it should still never be committed or attached to bug reports.

The broker's own burn map and 429 cooldowns are separate state. Pass
`--state-file <path>` (mode `0600`) to persist them across restarts; with no
state file they live only in memory and a restart forgets them. The state file
records node names and cooldown timestamps, never credentials.

### Quota exhaustion vs rate limiting

Both arrive as HTTP `429`, but they mean different things and the broker treats
them differently:

| Signal | Meaning | Broker behavior |
| --- | --- | --- |
| Quota exhausted (free allowance/usage message, no useful retry hint) | The account/daily allowance behind that exit is spent; retrying now cannot help. | Burn the node for the process (and persisted state), rotate to the next clean node, never select it again until the pool/state is refreshed. |
| Rate limited (`Retry-After`, burst/throttle message) | The exit is temporarily throttled. | Cool the node down for the hinted/bounded interval, rotate to another clean node now, and allow the node back after the cooldown. |

Each upstream try consumes one of `--max-attempts` (default 3, range 1–20), so
classification never turns into unbounded retries: when every candidate fails,
the last upstream `429` (status and body) is passed through unchanged. Tests:
`go test ./tools/native-free -run 'Quota|Rate'`. If the upstream response is
ambiguous, the broker prefers the conservative quota-burn behavior so an
exhausted exit is not hammered.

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
| `429` | Two classes, see "Quota exhaustion vs rate limiting": quota-exhausted burns the node, rate-limited cools it down; either way the broker rotates to another clean node up to `--max-attempts`, then passes the last upstream 429 body/status through. Burn/cooldown state is in memory unless `--state-file` persists it. |
| `401` | Passed through unchanged, with no rotation. The active credential is missing, expired, revoked, or the database row is wrong. Re-login with the official client, confirm the active row, and restart the broker. Do not rotate exits. |
| `403` | Passed through unchanged, with no rotation. The account/workspace/session is not allowed for this lane, the org id is wrong, the free lane is disabled, or the provider is enforcing terms. Do not rotate exits; fix identity or stop. |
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
go build -o /tmp/native-free ./tools/native-free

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
cp tools/native-free/native-free.service.example \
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
  `upstream_429_total` delta split by quota vs rate behavior (burns vs short
  cooldowns; see `/healthz` `burned` vs `cooldowns`);
- `node_rotations_total` — it must move, otherwise one exit is carrying all
  traffic (a single-proxy dependency);
- `active_leases` against `--max-concurrency` (queueing) and pool
  `clean_nodes` (must stay above the 10x margin for the active demand);
- latency total/average plus client-side TTFT and p95 from the harness.

For the reproducible 500 RPM / 10-minute evidence run use the load harness in
`tools/native-free/bench` (see `go run ./tools/native-free/bench --help`); it
emits machine-readable latency/error/TTFT/affinity reports and rejects runs
that only ever touch one proxy or one upstream. 500 RPM is about 8.34 req/s;
budget concurrency from measured latency (`concurrency ≈ rpm/60 × latency_s`)
and keep it under `--max-concurrency × clean-node count`. Run a short smoke
(e.g. 50–100 RPM for 1–2 minutes) first, then the full 10-minute scenario, and
archive only the aggregate report, never raw logs with request ids.

## Refresh runbook

1. Stop the broker (`systemctl --user stop native-free` or Ctrl-C).
2. Stop the `:8788` provider, rotators, and any concurrent judge.
3. Confirm one mihomo controller and one `ofm-outlet` group are in use.
4. Run `tools/clean-exit/judge.mjs` for the nodes you intend to admit; it writes
   the pool atomically with mode `0600`.
5. Start the broker and check `/healthz` and `/v1/models`.
6. Send one deliberate chat request and confirm success before restoring load.

## Secrets and repository hygiene

Never commit any of the following:

- the OpenCode credential database or any extracted token,
- the controller secret or proxy password (including a real environment file),
- local clean pool/state files or broker logs,
- the built `native-free` binary.

The repository `.gitignore` covers the built binary, the default
`clean-exit.json`, its atomic temp file, and `native-free*.log`; the existing
global `*.log` rule also covers redirected broker logs. The body template
`tools/native-free/official-body.json` is source data and must stay tracked.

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
covers the defaults); `tools/native-free/official-body.json` is source and
stays tracked.

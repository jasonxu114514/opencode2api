# Clean-exit judge and batch scanner

A dependency-free Node ESM tool that decides whether a mihomo exit is **clean**
using the native-free broker as the oracle. It stores the verdict in a small
JSON pool that the broker and a batch scanner can consult. A companion scanner
replenishes that pool in bounded batches.

```text
mihomo controller                 own mihomo mixed proxy
      |                                   |
      | PUT /proxies/ofm-outlet {name}    | CONNECT -> https://api.ipify.org
      v                                   v
  selected node  --------------------> exit IP + native inference
                                             |
                          POST /v1/chat/completions
                          X-Native-Proxy: <candidate proxy>
                                             |
                                   native-free broker
                                             |
                                   clean / burned / unknown
                                             |
                                   atomic 0600 pool file
```

## What "clean" means

A verdict is `clean` only when **all** of the following hold:

1. the exit IP was read successfully through the proxy being tested;
2. the already-running native-free broker returned HTTP `200` for one real
   native inference sent through that same proxy (`X-Native-Proxy`); and
3. the response body contained a non-empty assistant `content` string, either
   in a collapsed `chat.completion` JSON or in forwarded SSE chunks.

TCP reachability, an HTTP 200 from some other client, mihomo's own health
check, and a successful `api.ipify.org` lookup are **not** acceptance. They are
preconditions only. In short: **clean means a real native inference succeeded
through that exit, not TCP reachability.** This matters because the free-tier
quota is keyed by exit IP: a node can be perfectly reachable and still be
burned. Conversely, a node is not rejected merely because the IP probe works.

There is no official-client binary in this path. The judge never spawns a
client process; it only talks to the native-free broker over HTTP.

| Verdict | Meaning | Stored TTL |
| --- | --- | --- |
| `clean` | native broker returned 200 with non-empty assistant text | 6 h by default |
| `burned` | native broker returned 429, or the body reported quota/usage-limit | 48 h by default |
| `unknown` | timeout, transport failure, other HTTP status, empty/malformed 200, broker 5xx | 15 min by default |

Burned TTLs are intentionally much longer than clean TTLs. `--burned-ttl-ms`
must be greater than `--clean-ttl-ms`.

## Requirements

- Node 20+ (builtins only; no `npm install`).
- A running native-free broker built from `providers/opencode/native-free`, exposing
  `POST /v1/chat/completions` and `GET /healthz`, with `X-Native-Proxy` support.
  The broker needs its own working credential database and body template; see
  [`providers/opencode/native-free/README.md`](../native-free/README.md).
- A running mihomo with the `ofm-outlet` selector group and a controller
  secret. The default mixed proxy is `http://127.0.0.1:17892`.

The native broker URL is required. Pass `--native` or set `NATIVE_FREE_URL`. If
the broker is missing or unreachable, the judge and scanner fail with a clear
error before touching the selector. A missing native path never falls back to
another client.

## Usage

```sh
# Secrets are better passed through the environment than argv.
export MIHOMO_SECRET='...'
export CLEAN_EXIT_PROXY_AUTH='user:password'
export NATIVE_FREE_URL='http://127.0.0.1:8790'

node providers/opencode/clean-exit/judge.mjs \
  --node 'Rose | 🇸🇪 SE | HYSTERIA2 | 4' \
  --native "$NATIVE_FREE_URL" \
  --model deepseek-v4.1-flash-free \
  --controller http://127.0.0.1:17893 \
  --proxy http://127.0.0.1:17892 \
  --out /tmp/clean-exit.json
```

When the values live in the free-lane runtime file, extract them without
printing them:

```sh
RUNTIME=~/projects/projects/free-lane-provider/runtime.json
export MIHOMO_SECRET="$(jq -r .secret "$RUNTIME")"
export CLEAN_EXIT_PROXY_AUTH="$(jq -r .auth "$RUNTIME")"
node providers/opencode/clean-exit/judge.mjs \
  --node 'NODE NAME' \
  --native http://127.0.0.1:8790 \
  --controller "http://127.0.0.1:$(jq -r .controllerPort "$RUNTIME")" \
  --proxy "http://127.0.0.1:$(jq -r .mixedPort "$RUNTIME")" \
  --out /tmp/clean-exit.json
```

`--secret` is still accepted for compatibility, but it is visible in the
process list. Prefer `MIHOMO_SECRET`. The tool never prints the controller
secret, the proxy password, or the native broker bearer key, and never stores
them in the pool. Proxy credentials necessarily appear in the
`X-Native-Proxy` header so the broker can use the authenticated listener; that
header is never logged.

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--node <name>` | required | exact node name from the `ofm-outlet` group |
| `--native <url>` | `NATIVE_FREE_URL` | native-free broker base URL (required) |
| `--secret <secret>` | `MIHOMO_SECRET` | mihomo controller bearer secret |
| `--model <model>` | `deepseek-v4.1-flash-free` | native model id recorded in the pool |
| `--controller <url>` | `http://127.0.0.1:17893` | mihomo controller base URL |
| `--proxy <url>` | `http://127.0.0.1:17892` | mihomo mixed HTTP proxy |
| `--proxy-auth <user:pass>` | `CLEAN_EXIT_PROXY_AUTH` | proxy credentials if the listener authenticates |
| `--api-key <key>` | `NATIVE_FREE_API_KEY` | native broker bearer key, if enabled |
| `--out <path>` | `./clean-exit.json` | pool file path |
| `--timeout-ms <n>` | `180000` | bounded native request timeout (1000..900000) |
| `--clean-ttl-ms <n>` | `21600000` (6 h) | clean entry lifetime |
| `--burned-ttl-ms <n>` | `172800000` (48 h) | burned entry lifetime |
| `--unknown-ttl-ms <n>` | `900000` (15 min) | unknown entry lifetime |
| `-h`, `--help` | | print help; no network or filesystem I/O |

## Batch scan (replenishing the pool)

`judge.mjs` judges one hand-picked node. `scan.mjs` asks mihomo for the whole
`ofm-outlet` group, chooses candidates that still need a verdict, and judges
them in a bounded batch:

```sh
export MIHOMO_SECRET='...'
export CLEAN_EXIT_PROXY_AUTH='user:password'   # only if the listener authenticates

node providers/opencode/clean-exit/scan.mjs \
  --native http://127.0.0.1:8790 \
  --controller http://127.0.0.1:17893 \
  --proxy http://127.0.0.1:17892 \
  --out /tmp/clean-exit.json \
  --limit 5 \
  --order first
```

Candidate selection is deliberately boring:

1. `GET /proxies/ofm-outlet`; malformed names are counted and dropped.
2. Node names are deduplicated and skipped when `--out` has an unexpired entry
   for that node, regardless of status: a fresh `clean` entry is still usable,
   while `burned`/`unknown` entries count as spent until their TTL passes.
3. `--node` may be repeated to narrow the scan. Every named node must exist in
   the group, repeats are collapsed, and the same pool filter still applies
   (use `judge.mjs` if you deliberately want to force a re-judge).
4. The remaining nodes keep controller order (`--order first`) or are shuffled
   (`--order random`), then truncated to `--limit`.

Each candidate is judged by `./judge.mjs`, which sends one native request
through `X-Native-Proxy`. A judge writes a private temporary pool next to
`--out`; after a successful exit the scanner merges that verified entry into
`--out` with the same atomic 0600 write used by the single-node judge. A failed
judge is reported and leaves the pool alone.

### Scanner flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--secret <secret>` | `MIHOMO_SECRET` | mihomo controller bearer secret (required) |
| `--native <url>` | `NATIVE_FREE_URL` | native-free broker base URL (required) |
| `--controller <url>` | `http://127.0.0.1:17893` | mihomo controller base URL |
| `--proxy <url>` | `http://127.0.0.1:17892` | mihomo mixed HTTP proxy |
| `--proxy-auth <user:pass>` | `CLEAN_EXIT_PROXY_AUTH` | proxy credentials if needed |
| `--api-key <key>` | `NATIVE_FREE_API_KEY` | native broker bearer key, if enabled |
| `--node <name>` | whole group | restrict the scan to this node; repeatable |
| `--limit <n>` | `5` | maximum candidates per run (1..100) |
| `--concurrency <n>` | `1` | judges in flight (1..8); see the selector caveat |
| `--order <first\|random>` | `first` | candidate order before the limit |
| `--model <model>` | `deepseek-v4.1-flash-free` | native model id |
| `--out <path>` | `./clean-exit.json` | pool file path |
| `--timeout-ms <n>` | `180000` | per-judge native request timeout (1000..900000) |
| `--clean-ttl-ms <n>` | `21600000` (6 h) | clean entry lifetime |
| `--burned-ttl-ms <n>` | `172800000` (48 h) | burned entry lifetime |
| `-h`, `--help` | | print help; no network or filesystem I/O |

### Selector caveat

mihomo's `ofm-outlet` choice is global state. The default `--concurrency 1`
runs judges strictly one at a time: select node, let connections settle, probe
the exit IP, send the native request through `X-Native-Proxy`, then merge the
verdict. `--concurrency` above 1 only overlaps the child processes; there is
still one global current node, so a judge can measure another candidate's exit
IP and the verdict can be attributed to the wrong node. Treat values above 1 as
diagnostic only, and never run the scanner beside `judge.mjs`, a rotator, or a
broker request that is not using `X-Native-Proxy`.

The broker's `X-Native-Proxy` path deliberately bypasses its own clean-pool
selector and does not burn nodes: the judge owns candidate health and quota
policy while it runs. A normal broker request without `X-Native-Proxy` still
uses the selector and the persisted clean pool, so run at most one selector-
driving process per mihomo instance.

### Safe limits

- Start with the default `--limit 5`; the hard cap is 100. Every candidate is a
  full native inference bounded by `--timeout-ms` and consumes free-tier quota
  for that exit. TTL filtering keeps known-good and spent nodes out of later
  batches.
- Keep `--concurrency 1` unless you explicitly accept the selector race.
- Use `--node` to probe a small known set; use `--order random` when the group
  is much larger than the batch and controller order is biased.
- The scanner reads the pool before touching the controller and refuses an
  invalid JSON or wrong-version pool instead of silently replacing it. Run it
  only while no rotator or broker request owns the selector.

The final stdout line is one JSON object: `out`, `order`, `concurrency`,
`selection` counters, `selected`/`judged`/`clean`/`burned`/`unknown`/`failed`/
`durationMs`, and a per-node `results` array. It never contains the controller
secret or proxy credentials. Exit status is `0` when every selected candidate
produced a stored verdict (including no candidates), `2` for usage errors, and
`1` for controller, pool, or judge failures.

## What a run does

1. Parses and validates flags. `--help` stops here.
2. Verifies the native broker is reachable at `--native` (`GET /healthz`); a
   missing or non-native endpoint is an operational error.
3. `GET /proxies/ofm-outlet`, confirms the requested node is in `all`, then
   `PUT /proxies/ofm-outlet` with `{"name":"<node>"}`.
4. Polls the controller until `now` equals the requested node, then waits
   300 ms for new connections to settle.
5. Opens an HTTP `CONNECT` tunnel through the selected mihomo proxy to
   `https://api.ipify.org` and validates the returned literal IP.
6. `POST /v1/chat/completions` to the native broker with
   `X-Native-Proxy: <same proxy>` and a small prompt. The whole exchange is
   bounded by `--timeout-ms`; the response body is capped at 2 MiB.
7. Classifies the native response, merges it into the pool, and writes the pool
   with an atomic rename.

A broker transport failure before any HTTP response is `unknown`: it proves
nothing about the candidate. A `429` or quota marker is `burned`: it is the
provider rejecting that exit. A `200` with non-empty text is `clean`.

The exit authoritatively belongs to the requested node only while the
`ofm-outlet` selection is left alone. Do not run another rotor or a second
judge against the same group concurrently; the pool merge is atomic, but the
mihomo selection is global last-writer-wins.

## Store format

```json
{
  "version": 1,
  "updatedAt": "2026-12-14T00:00:00.000Z",
  "nodes": {
    "50.7.95.228": {
      "ip": "50.7.95.228",
      "node": "Rose | 🇸🇪 SE | HYSTERIA2 | 4",
      "status": "clean",
      "verifiedAt": "2026-12-14T00:00:00.000Z",
      "ttlMs": 21600000,
      "model": "deepseek-v4.1-flash-free"
    }
  }
}
```

- Keys are exit IPs; values are canonical entries. Unknown fields are dropped.
- `verifiedAt` and `updatedAt` are ISO-8601 strings; `ttlMs` is milliseconds.
- Every merge re-reads the existing pool, drops expired or malformed entries,
  and replaces the entry for the same IP. Unrelated unexpired entries survive.
- A corrupt or wrong-version pool is treated as empty and replaced on the next
  successful judgement; a warning is printed for invalid JSON.
- The file is written to a same-directory temporary file, `chmod 0600`,
  `fsync`ed, then atomically renamed. It never contains the controller secret,
  proxy credentials, or the broker bearer key.

Clean entries expire after their `ttlMs`; a rotator should filter them by
`verifiedAt + ttlMs` before use. Burned entries stay blocked for the longer
burned TTL. The `node` field is the exact name to re-select in mihomo.

## Exit status

| Status | Meaning |
| --- | --- |
| `0` | success: a verdict was recorded, or `--help` was printed |
| `2` | usage or flag validation error (including a missing `--native`) |
| `1` | operational failure before a verdict could be stored (native broker unreachable, controller, proxy, IP check, file I/O) |

The JSON summary printed on stdout contains only `status`, `ip`, `node`,
`model`, `out`, and a fixed `reason`; it contains no secrets and does not
contain the raw native body.

## Tests

```sh
node --test providers/opencode/clean-exit/lib.test.mjs
```

The test suite uses `node:test` and pure fixtures only: no live proxy, no
mihomo, no native broker, and no external network. It covers clean/burned/
unknown classification for collapsed JSON and SSE responses, native response
parsing, 429/quota handling, timeout/transport failures, IP validation, TTL
boundaries, pool merge/pruning, malformed JSON, flag validation including the
required native path, batch candidate filtering/dedup/ordering, multi-entry
pool merges, scan summaries, and both `--help` paths.

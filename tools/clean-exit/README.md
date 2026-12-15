# Clean-exit judge and batch scanner

A dependency-free Node ESM tool that decides whether a mihomo exit is **clean**
using the only oracle that matters: the official OpenCode CLI. It then stores
the verdict in a small JSON pool that a later rotator can consult. A companion
scanner replenishes that pool in bounded batches.

```text
mihomo controller                 own mihomo mixed proxy
      |                                   |
      | PUT /proxies/ofm-outlet {name}    | CONNECT -> https://api.ipify.org
      v                                   v
  selected node  --------------------> exit IP + official client
                                             |
                                   /usr/bin/opencode run
                                             |
                                   clean / burned / unknown
                                             |
                                   atomic 0600 pool file
```

## What "clean" means

A verdict is `clean` only when **all** of the following hold:

1. the exit IP was read successfully through the proxy being tested;
2. `/usr/bin/opencode run --model <model> --auto --thinking --format json
   'Reply exactly: OK'` exited with status 0; and
3. its stdout contained at least one official JSON `text` event with a
   non-empty `part.text`.

TCP reachability, an HTTP 200 from some other client, mihomo's own health
check, and a successful `api.ipify.org` lookup are **not** acceptance. They are
preconditions only. In short: **clean means the official client's 200 (exit 0
plus a non-empty text event), not TCP reachability.** This matters because the
free-tier quota is keyed by exit IP: a node can be perfectly reachable and still
be burned for the official client. Conversely, a node is not rejected merely
because the IP probe works.

The official binary is fixed at `/usr/bin/opencode`; there is no flag to
substitute another client. The official event shape is:

```json
{"type":"text","part":{"type":"text","text":"OK"}}
```

Plain stdout such as `OK`, stderr text, a tool event, or an empty text event does
not count.

| Verdict | Meaning | Stored TTL |
| --- | --- | --- |
| `clean` | official client exited 0 with non-empty text | 6 h by default |
| `burned` | output contained `429` or `Free usage limit` | 48 h by default |
| `unknown` | timeout, non-zero exit without 429, no text event, malformed output, spawn failure | 15 min by default |

Burned TTLs are intentionally much longer than clean TTLs. `--burned-ttl-ms`
must be greater than `--clean-ttl-ms`.

## Requirements

- Node 20+ (builtins only; no `npm install`).
- `/usr/bin/opencode` (v2.x as used by the free lane).
- A running mihomo with the `ofm-outlet` selector group and a controller
  secret. The default mixed proxy is `http://127.0.0.1:17892`.

## Usage

```sh
# Secrets are better passed through the environment than argv.
export MIHOMO_SECRET='...'
export CLEAN_EXIT_PROXY_AUTH='user:password'

node tools/clean-exit/judge.mjs \
  --node 'Rose | 🇸🇪 SE | HYSTERIA2 | 4' \
  --model opencode/deepseek-v4.1-flash-free \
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
node tools/clean-exit/judge.mjs \
  --node 'NODE NAME' \
  --controller "http://127.0.0.1:$(jq -r .controllerPort "$RUNTIME")" \
  --proxy "http://127.0.0.1:$(jq -r .mixedPort "$RUNTIME")" \
  --out /tmp/clean-exit.json
```

`--secret` is still accepted for compatibility, but it is visible in the
process list. Prefer `MIHOMO_SECRET`. The tool never prints the controller
secret or the proxy password and never stores either in the pool. The
controller secret is removed from the official client's environment; proxy
credentials necessarily appear in the child's `HTTP_PROXY`/`HTTPS_PROXY` URL so
the official client can use the authenticated listener.

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--node <name>` | required | exact node name from the `ofm-outlet` group |
| `--secret <secret>` | `MIHOMO_SECRET` | mihomo controller bearer secret |
| `--model <model>` | `opencode/deepseek-v4.1-flash-free` | official client model |
| `--controller <url>` | `http://127.0.0.1:17893` | mihomo controller base URL |
| `--proxy <url>` | `http://127.0.0.1:17892` | mihomo mixed HTTP proxy |
| `--proxy-auth <user:pass>` | `CLEAN_EXIT_PROXY_AUTH` | proxy credentials if the listener authenticates |
| `--out <path>` | `./clean-exit.json` | pool file path |
| `--timeout-ms <n>` | `180000` | bounded official-client timeout (1000..900000) |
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

node tools/clean-exit/scan.mjs \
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

Each candidate is judged by `./judge.mjs`, whose only oracle is
`/usr/bin/opencode`; the native broker is never started. A judge writes a
private temporary pool next to `--out`; after a successful exit the scanner
merges that verified entry into `--out` with the same atomic 0600 write used by
the single-node judge. A failed judge is reported and leaves the pool alone.

### Scanner flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--secret <secret>` | `MIHOMO_SECRET` | mihomo controller bearer secret (required) |
| `--controller <url>` | `http://127.0.0.1:17893` | mihomo controller base URL |
| `--proxy <url>` | `http://127.0.0.1:17892` | mihomo mixed HTTP proxy |
| `--proxy-auth <user:pass>` | `CLEAN_EXIT_PROXY_AUTH` | proxy credentials if needed |
| `--node <name>` | whole group | restrict the scan to this node; repeatable |
| `--limit <n>` | `5` | maximum candidates per run (1..100) |
| `--concurrency <n>` | `1` | judges in flight (1..8); see the selector caveat |
| `--order <first\|random>` | `first` | candidate order before the limit |
| `--model <model>` | `opencode/deepseek-v4.1-flash-free` | official client model |
| `--out <path>` | `./clean-exit.json` | pool file path |
| `--timeout-ms <n>` | `180000` | per-judge official-client timeout (1000..900000) |
| `--clean-ttl-ms <n>` | `21600000` (6 h) | clean entry lifetime |
| `--burned-ttl-ms <n>` | `172800000` (48 h) | burned entry lifetime |
| `-h`, `--help` | | print help; no network or filesystem I/O |

### Selector caveat

mihomo's `ofm-outlet` choice is global state. The default `--concurrency 1`
runs judges strictly one at a time: select node, let connections settle, probe
the exit IP, run the official client, then merge the verdict. `--concurrency`
above 1 only overlaps the child processes; there is still one global current
node, so a judge can measure another candidate's exit IP and the verdict can be
attributed to the wrong node. Treat values above 1 as diagnostic only, and
never run the scanner beside `judge.mjs`, a rotator, or the native broker.

### Safe limits

- Start with the default `--limit 5`; the hard cap is 100. Every candidate is a
  full official-client run bounded by `--timeout-ms` and consumes free-tier
  quota for that exit. TTL filtering keeps known-good and spent nodes out of
  later batches.
- Keep `--concurrency 1` unless you explicitly accept the selector race.
- Use `--node` to probe a small known set; use `--order random` when the group
  is much larger than the batch and controller order is biased.
- The scanner reads the pool before touching the controller and refuses an
  invalid JSON or wrong-version pool instead of silently replacing it. Run it
  only while no rotator or broker owns the selector.

The final stdout line is one JSON object: `out`, `order`, `concurrency`,
`selection` counters, `selected`/`judged`/`clean`/`burned`/`unknown`/`failed`/
`durationMs`, and a per-node `results` array. It never contains the controller
secret or proxy credentials. Exit status is `0` when every selected candidate
produced a stored verdict (including no candidates), `2` for usage errors, and
`1` for controller, pool, or judge failures.

## What a run does

1. Parses and validates flags. `--help` stops here.
2. Verifies `/usr/bin/opencode` is executable.
3. `GET /proxies/ofm-outlet`, confirms the requested node is in `all`, then
   `PUT /proxies/ofm-outlet` with `{"name":"<node>"}`.
4. Polls the controller until `now` equals the requested node, then waits
   300 ms for new connections to settle.
5. Opens an HTTP `CONNECT` tunnel through the selected mihomo proxy to
   `https://api.ipify.org` and validates the returned literal IP.
6. Runs the official client with `HTTP_PROXY` and `HTTPS_PROXY` pointing at the
   same mihomo proxy. The child is bounded by `--timeout-ms` and a 2 MiB
   output capture cap.
7. Classifies the result, merges it into the pool, and writes the pool with an
   atomic rename.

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
      "model": "opencode/deepseek-v4.1-flash-free"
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
  `fsync`ed, then atomically renamed. It never contains the controller secret
  or proxy credentials.

Clean entries expire after their `ttlMs`; a rotator should filter them by
`verifiedAt + ttlMs` before use. Burned entries stay blocked for the longer
burned TTL. The `node` field is the exact name to re-select in mihomo.

## Exit status

| Status | Meaning |
| --- | --- |
| `0` | success: a verdict was recorded, or `--help` was printed |
| `2` | usage or flag validation error |
| `1` | operational failure before a verdict could be stored (controller, proxy, IP check, file I/O, missing binary) |

The JSON summary printed on stdout contains only `status`, `ip`, `node`,
`model`, `out`, and a fixed `reason`; it contains no secrets and does not
contain the raw model output.

## Tests

```sh
node --test tools/clean-exit/lib.test.mjs
```

The test suite uses `node:test` and mocked results only: no live proxy, no
mihomo, no OpenCode invocation, and no network. It covers clean/burned/unknown
classification, official-only event acceptance, IP validation, TTL boundaries,
pool merge/pruning, malformed JSON, flag validation, batch candidate
filtering/dedup/ordering, multi-entry pool merges, scan summaries, and both
`--help` paths.

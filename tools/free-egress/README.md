# Free egress from public GitHub subscriptions

A dependency-free Node ESM scraper that finds public free-VPN/free-proxy
subscription links on GitHub, validates and classifies them, and writes:

1. a mihomo config whose `load-balance` group uses every valid subscription as a
   `proxy-provider`, and
2. a one-line opencode2api proxyfile pointing at mihomo with `#pool`.

Node 18+ (builtins only, no npm install). The CLI imports helpers from
[`lib.mjs`](./lib.mjs).

## Architecture

```text
GitHub repos + READMEs          direct subscription seeds
        |                                |
        +--------> candidate URLs <------+
                        |
          bounded fetch pool (concurrency,
          AbortController timeout, 5 MiB cap,
          SSRF guard on every redirect)
                        |
          classify: clash YAML | ss/vmess/vless/... URI list
                        |
        +---------------+----------------+
        |                                |
  free-egress-out/mihomo.yaml     free-egress-out/opencode2api.proxies
  proxy-providers p0..pN          http://user:pass@127.0.0.1:7890#pool
  load-balance ofm-outlet                  |
        |                                  |
        +-------- opencode2api <-----------+
             fresh connection per attempt
```

mihomo owns provider refresh and health checks. opencode2api sees a single HTTP
proxy endpoint; `#pool` makes it open a fresh connection for every upstream
attempt, so mihomo's round-robin group can select a different exit each time.
The advertised node count of a subscription is not exit capacity: dead and
shared nodes are common, and the 500 RPM sizing in this document assumes many
fewer *live* exits than advertised.

## Quick start

```sh
# No search API, built-in seeds only:
node tools/free-egress/scrape.mjs --out free-egress-out --no-search

# With GitHub repository search (optional token raises rate limits):
GITHUB_TOKEN=github_pat_xxx node tools/free-egress/scrape.mjs \
  --out free-egress-out --max-repos 20 --max-subs 40

# Choose the proxy credentials instead of the random default password:
node tools/free-egress/scrape.mjs --user ofm --password 'choose-a-secret'

# Docker gateway: bind mihomo to the bridge gateway and use the same host
# in the proxyfile (adjust the subnet if compose uses another IPAM range):
node tools/free-egress/scrape.mjs --bind-address 172.21.0.1 --proxy-host 172.21.0.1 --allow-lan
```

Built-in repo seeds: `EEvanescence/4Diana`, `NiREvil/vless`, `freefq/free`,
`aiboboxx/v2rayfree`, `mfuu/v2ray`, `ermaozi/get_subscribe`,
`peasoft/NoMoreWalls`, `ripaojiedian/freenode`, `anaer/Sub`,
`barry-flynn/free-proxy`, `barry-far/V2ray-Config`,
`igareck/vpn-configs-for-russia`. Built-in direct subscriptions:
`EEvanescence/4Diana/AllConfigsSub.txt` and
`barry-far/V2ray-Config/All_Configs_Sub.txt` (together >13.8K advertised URI
entries in recent runs).

`--seeds <file>` adds one repo (`owner/repo`) or one `http(s)` URL per line;
blank lines and `#` comments are ignored. Custom seeds are used before the
built-ins.

Flags: `--out`, `--seeds`, `--no-search`, `--max-repos` (20), `--max-subs` (40),
`--concurrency` (8), `--timeout-ms` (15000), `--mixed-port` (7890), `--user`
(free), `--password` (random 16-byte base64url), `--help`. `--help` performs no
network I/O. `--max-subs` caps subscription URLs fetched, not node count.

## Output files

The output directory is created with mode `0700`; every written file is `0600`.

| Path | Contents |
| --- | --- |
| `mihomo.yaml` | `proxy-providers` p0..pN, `load-balance` group `ofm-outlet`, gstatic 204 health checks, `MATCH,ofm-outlet` |
| `providers/` | mihomo's provider cache (`p0.yaml`, ...); populated by mihomo |
| `opencode2api.proxies` | exactly one line: `http://user:pass@<host>:<port>#pool` |
| `report.json` | timestamp, counts, per-provider `{name, host, kind, proxyCount}`, `totalProxyCount`, rejected count, non-secret errors |

`report.json` uses only the redacted host for each provider and strips query
strings from error URLs. The gateway password appears only where it must:
`mihomo.yaml` and `opencode2api.proxies`.

On exit status `1` (no valid providers), only `report.json` and `providers/`
are written; `mihomo.yaml` and `opencode2api.proxies` are not emitted, and any
files left by an earlier successful run are untouched. Do not point
opencode2api at a stale output directory after a failed run.

The default password is random and is not printed by the CLI. Read it from
the generated proxyfile if you did not pass `--password`.

## Run mihomo, then opencode2api

```sh
cd free-egress-out
mihomo -d . -f mihomo.yaml
```

Keep that process running. The provider paths are relative to `-d`, so start
mihomo from the output directory (or use an absolute `-d` after renaming the
config to `config.yaml`).

Point opencode2api at the generated proxyfile (relative paths resolve beside
the opencode2api config file):

```json
{
  "proxyfile": "free-egress-out/opencode2api.proxies"
}
```

Start or restart opencode2api. Its proxy list now contains the single
`127.0.0.1:7890` entry with `#pool`; each attempt connects fresh to mihomo,
which picks a provider from the load-balance group. The credentials in the
proxyfile must match `mixed-port` and `authentication` in `mihomo.yaml`.

## Stop the old rotator before switching

The generated config deliberately omits `external-controller`/`secret` and uses
a `load-balance` group. The existing `rotate-free.mjs`, `rotate-on-429.mjs`,
and `egress-guard.py` are built for the old single-node `url-test` outlet.
`rotate-free.mjs` rewrites opencode2api's `config.json` proxy fields and
restarts the daemon, which would replace this generated `proxyfile` with the
old single exit. `rotate-on-429.mjs` rotates the old `ofm-outlet` group, and
`egress-guard.py` re-pins the managed 4Diana provider; both keep fighting the
new pool if left running.

Before pointing opencode2api at `opencode2api.proxies`:

```sh
pgrep -af 'rotate-free|rotate-on-429|egress-guard'
systemctl --user stop ofm-rotate-guard.service ofm-egress-guard.service
# Also stop/retire the old mihomo-ofm-egress.service, or run the generated
# mihomo.yaml on a different port and use that port in the proxyfile.
```

If you want to keep the controller instead, add `external-controller` and
`secret` to `mihomo.yaml` and update the rotator to treat the `load-balance`
group as a pool; that is not the default path. Verify no old rotator process
remains before trusting the new pool.

## Capacity and sizing

At a 500 RPM target:

- 500 RPM ≈ **8.33 RPS**.
- At ~32 s end-to-end latency, ≈ **267 requests in flight** (8.33 × 32).
- Output throughput: ≈ **17.1K tok/s at 2K output** in the observed mix
  (observed ~2.05K-token average; exact 8.33 × 2000 gives ≈16.7K).
- The observed exit mix supports ≈ **69 exits** for that in-flight load (≈267
  in-flight ÷ ~3.9 concurrent requests per exit), and ≈ **140 exits** for 2×
  headroom. Plan against live exits, not list size.

### 10K nodes is not 10K exits

A subscription with thousands of `vless://`/`ss://`/`trojan://` entries says
nothing about usable capacity. Most public nodes are dead, duplicated,
throttled, or blocked for the upstream you care about. mihomo's gstatic
`generate_204` check proves only basic HTTP reachability, not model-provider
access or quota. A 10K-node scrape can still yield a few dozen usable exits;
that is why the generator requires many providers and why you should keep
2× headroom, refresh subscriptions, and monitor 429s rather than scaling
concurrency to compensate.

### Free-tier quotas and shared pools

The upstream free lane is per-IP and rate-limited: shared public exits are used
by many people, so a single exit can return 429 while healthy at the TCP level.
A subscription's nodes are often a shared pool, not dedicated capacity. Do not
raise `--concurrency`, request rate, or in-flight count to "fix" 429s; rotate
exits, refresh providers, and honor cooldowns. opencode2api walks the proxy
list on 429, and `#pool` gives it a fresh connection per attempt.

## Security and terms

- Public free proxies are untrusted. The operator can log, modify, or block
  traffic. Use them for the **anonymous free lane only** — never send API keys,
  paid-account credentials, cookies, personal data, or anything confidential.
- Treat the output directory as a secret: `mihomo.yaml` and
  `opencode2api.proxies` contain the proxy password, and subscription URLs may
  embed access tokens. They are written `0600`; do not commit them. Add
  `free-egress-out/` to your local `.gitignore`.
- Check the terms of service of every subscription provider and the laws of
  your jurisdiction. Scraping public links does not grant permission to abuse
  free tiers.
- The scraper only issues GET requests to public HTTP(S) URLs. It rejects
  localhost/private/link-local targets on the initial URL and every redirect
  (SSRF guard), caps responses at 5 MiB, and never sends `GITHUB_TOKEN` to
  subscription hosts.

## GitHub limits and troubleshooting

- Unauthenticated GitHub search is limited to ~10 requests/minute; core API is
  ~60/hour. Set `GITHUB_TOKEN` (never logged) to raise limits. On 401/403/429
  the CLI warns, stops searching, and continues with the built-in seeds.
- `README.md` is fetched from `raw.githubusercontent.com` on `main`, then
  `master`; repositories without either are skipped.
- Exit status `1` with no providers: inspect `report.json` errors (redacted),
  check DNS/network access to GitHub and raw subscription hosts, try
  `--max-repos`/`--max-subs` higher, or add fresh seeds and run later.
- mihomo logs provider download failures: expired or rate-limited subscription
  URLs are expected. Delete stale `providers/*.yaml` and restart mihomo after a
  re-scrape if a provider keeps failing.
- `node tools/free-egress/scrape.mjs --help` prints usage without network
  access and is the quickest check that the CLI is wired correctly.

## Illustrative output

See [`mihomo.example.yaml`](./mihomo.example.yaml) and
[`proxyfile.example`](./proxyfile.example). They use placeholder URLs and
credentials; generated files contain the real random or supplied password.

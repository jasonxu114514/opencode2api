# Subscription Discovery (`egress-core/discovery`)

A dependency-free Node ESM scraper that discovers public proxy/VPN subscription
links on GitHub, validates and classifies them, and writes:

1. `mihomo.yaml` — a mihomo configuration with a `load-balance` group (`egress-pool`) over every valid source.
2. `pool.proxies` — a single-line proxy entry pointing at the local mihomo listener (`http://[user:pass@]<host>:<port>#pool`).
3. `report.json` — counts, redacted source hosts, and non-secret errors.

## Quick start

```sh
# Built-in seeds only (no GitHub search API):
node egress-core/discovery/scrape.mjs --out egress-discovery-out --no-search

# With GitHub repository search (optional token raises rate limits):
GITHUB_TOKEN=github_pat_xxx node egress-core/discovery/scrape.mjs \
  --out egress-discovery-out --max-repos 20 --max-subs 40
```

## Output files

The output directory is created with mode `0700`; every written file is `0600`.

| Path | Contents |
| --- | --- |
| `mihomo.yaml` | `proxy-providers` `p0..pN`, `load-balance` group `egress-pool`, gstatic 204 health checks, `MATCH,egress-pool` |
| `providers/` | materialized source files (`p0.yaml`, ...) |
| `pool.proxies` | single line: `http://user:pass@<host>:<port>#pool` |
| `report.json` | timestamp, counts, redacted source hosts, non-secret errors |

## Security

- Treat the output directory as private (`0700`/`0600`): `mihomo.yaml` and `pool.proxies` contain the proxy password.
- The scraper only issues GET requests to public HTTP(S) URLs, rejects localhost/private/link-local targets on the initial URL and every redirect (SSRF guard), caps responses at 5 MiB, and never sends `GITHUB_TOKEN` to subscription hosts.

## Illustrative output

See [`mihomo.example.yaml`](./mihomo.example.yaml) and [`pool.proxies.example`](./pool.proxies.example).

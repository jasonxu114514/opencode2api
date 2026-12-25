# egress-core

Standalone proxy/IP harvesting, reachability validation, isolated slot lifecycle,
layered caching, and exit availability scheduling.

`egress-core` works exclusively with proxy URIs, exit IPs, network namespaces,
and generic availability feedback. It exposes no listening HTTP server and
contains no upstream API or application protocol logic.

## Modules

- `lib.mjs` — URI classification, subscription decoding, slot specs, nftables/route plans, mihomo YAML rendering (`EXIT_GROUP_NAME = "egress-pool"`).
- `caches.mjs` — `ConfigCache` (4h TTL), `LiveCache` (30m TTL), `configId` (SHA-256 URI digest), atomic `0600` persistence.
- `scheduler.mjs` — `ExitFlow` bounded working buffer with per-exit token buckets, generic cooldown/exhaustion tracking, `classifyThrottle`, `measureExitRate`, `runFlow`.
- `system.mjs` — Linux network namespace / mihomo / nftables driver with configurable generic `probeTargets`.
- `slots.mjs` — `SlotManager` for slot bootstrap/start/stop/swap, candidate probing, subscription harvesting, local listener lifecycle, and read-only JSON inventory.
- `cli.mjs` — CLI (`bootstrap`, `up`, `down`, `status`, `swap`, `probe`, `harvest`, `facades`, `live`, `exits`, `exec`).
- `discovery/` — Subscription discovery scraper (`scrape.mjs`) producing `mihomo.yaml`, `pool.proxies`, and `report.json`.

## Tests

```sh
node --test egress-core
```

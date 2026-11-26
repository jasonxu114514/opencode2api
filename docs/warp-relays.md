# Docker WARP relay pool

opencode2api owns a pool of Docker containers, each running Cloudflare WARP in
userspace (`warp-lite`). Every container registers its own Cloudflare device, so
every relay has its own **public egress** and therefore its own free-model
allowance.

## Why Docker and not the built-in `warp.Pool`

The in-process pool binds each exit's outer WireGuard socket to one host source
address (`warp.source_ipv6`, a single `/64` here). All exits then share one
public egress and one quota bucket. Containers avoid this: each registers
separately and lands on a different egress `/64`.

## Egress identity

Quota is keyed on the **observed public address**, which is *not* the address
inside the tunnel:

| relay | inner (assigned) | observed (what opencode sees) |
|---|---|---|
| 1 | `2606:4700:110:8eda:…/128` | `2a09:bac5:3372:248c::3a4:64` |
| 2 | `2606:4700:110:8c97:…/128` | `2a09:bac5:3373:28d2::411:10` |

Observed egress is stable while the tunnel stays up (measured 3/3 identical
seconds apart), but a restart re-handshakes and can land on a different egress
(measured `2a09:bac1:27c0:…` → `2a09:bac1:2780:…`). It is read with a Cloudflare
trace through the relay's SOCKS port (`https://api64.ipify.org`), never with
`docker exec ip addr`. Free-quota accounting is keyed by the **observed egress
address**, not the relay's proxy URL: a re-key that lands on a new egress starts
a new bucket, and a recycled address keeps the usage it already accumulated. A
drift that is only a rename of the same address does not split the count.

## Rotation rule

A genuine quota refusal is `429` with `Free usage limit reached` /
`FreeUsageLimitError`. Anything else is a hiccup and must not rotate.

Relays frequently return one or two genuine-looking 429s and then serve again,
so **an observed 429 never rotates by itself**. Two independent triggers exist,
and both funnel into one confirmation probe sent through the relay's own SOCKS
port with a fresh session:

1. **Observed 429** → mark the relay suspect. A success from that relay clears
   the mark. When a suspect is `confirm_seconds` old (and has not served since),
   probe it once:
   - probe `200` → clear, it was a hiccup;
   - probe genuine `429` → rotate;
   - probe anything else → retry later with backoff.
2. **Near limit** → once a relay has *learned* its own daily floor (see
   "Quota estimate"), probe once when its tracked accepted-request count reaches
   `learned_floor - near_limit_margin`. `429` → rotate, otherwise keep serving
   and do not probe again until the count has moved another
   `near_limit_margin`. A relay with no learned floor is never probed on this
   trigger: the console's `assumed_daily_limit` is a display hint, not a real
   allowance.

## Quota estimate

The upstream exposes no remaining-quota endpoint, so a relay's allowance is
never known up front and real allowances vary between exits (~196–256), not a
fixed 200. Only two facts are observable:

- accepted requests prove `allowance >= used`;
- a genuine daily refusal (`429` + `Free usage limit reached`, with
  `Retry-After` landing on the next UTC midnight) proves the boundary was
  reached, so the accepted count at that moment becomes the relay's **learned
  floor**.

The floor only ever rises, is remembered per relay across days, and is reported
as `limit` with `limit_source: "learned"`. Before a relay teaches its floor the
pool reports `limit: 0` and `limit_source: "unknown"`, and the console shows the
used count without a denominator. `exhausted` is the observed fact (the exit
refused this model), never a comparison against a guessed limit: a refusal
marks the scope exhausted even when it carries no midnight `Retry-After`, because
the hint is only needed to learn the allowance floor, not to observe the refusal.
Free quota is keyed by the observed egress address, and a refusal is also
remembered per `(egress, model)`: the same exit can refuse one model while still
serving another, and every refusal benches that pair for an hour so failover
stops walking drained IPs under one session identity.

Rotation is always a **re-key**, never a plain restart. A restart re-handshakes
an unchanged registration: the assigned `/128` stays and the egress may or may
not move, so it cannot be relied on to reset the relay's identity. A re-key
drops `wg0.conf`, registers a new device, and therefore always produces a new
inner address and a fresh egress.

```
docker exec <name> rm -f /etc/wireguard/wg0.conf
docker restart <name>
```

Then re-read the observed egress. If it did not change, or duplicates another
relay's egress, re-key again (bounded at 3 attempts) before giving up and
marking the relay failed. After a successful re-key, probe once: a fresh egress
that already returns 429 means someone else burned it, so re-key again.

## Containers

One container per relay, no compose file, no router/app container, no
cloudflared:

```
docker run -d --name <container_prefix><i> \
  --cap-add NET_ADMIN \
  --sysctl net.ipv4.conf.all.src_valid_mark=1 \
  --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  --sysctl net.ipv6.conf.all.forwarding=1 \
  -e ALLOW_NO_AUTH=1 -e ENABLE_IPV6=1 -e ENDPOINT_IP=<endpoint[i]> \
  --restart unless-stopped --memory 32m \
  -v <volume_prefix><i>:/etc/wireguard \
  -p 127.0.0.1:<port_base + i>:1080 \
  <image>
```

The WARP data volume is kept when a container is stopped or removed, so the
relay keeps its registration (and egress) until an explicit re-key.

Default endpoint table (copied from the pool repo, `(i-1) % len`):

```
162.159.192.1:2408   162.159.192.2:2408   162.159.192.3:2408
162.159.192.4:2408   162.159.192.5:2408   162.159.192.6:2408
162.159.192.7:2408   162.159.192.8:2408   162.159.193.1:2408
188.114.96.1:2408
```

## Config

```json
"warp_docker": {
  "enabled": true,
  "image": "warp-lite:latest",
  "count": 20,
  "port_base": 10800,
  "container_prefix": "warp-relay-warp-",
  "volume_prefix": "warp-data-",
  "confirm_seconds": 5,
  "near_limit_margin": 10
}
```

`warp.enabled` and `warp_docker.enabled` are mutually exclusive. While enabled,
the relay SOCKS URLs are appended to the runtime proxy list, deduplicated
against anything already configured.

## Admin API

All routes are behind the existing session + CSRF middleware.

`GET /api/warp-relays`

```json
{
  "enabled": true,
  "count": 20,
  "image": "warp-lite:latest",
  "relays": [
    {
      "index": 1,
      "name": "warp-relay-warp-1",
      "proxy": "socks5h://127.0.0.1:10801",
      "state": "running",
      "tunnel": "2606:4700:110:.../128",
      "egress": "2a09:bac5:3372:248c::3a4:64",
      "used": 37,
      "limit": 196,
      "limit_source": "learned",
      "remaining": 159,
      "exhausted": false,
      "strikes": 0,
      "suspect": false,
      "last_rotation": "2026-11-24T07:57:00Z",
      "error": ""
    }
  ]
}
```

`POST /api/warp-relays/ensure` → creates missing containers and starts stopped
ones, returns the same shape as `GET`.

`POST /api/warp-relays/action` with `{"index": 1, "action": "start|stop|restart|rekey|remove"}`
→ `{"ok": true}`. `{"action": "rekey_all"}` (index ignored) schedules a re-key of
every relay and → `{"ok": true, "total": N}` immediately.

`PUT /api/warp-relays/scale` with `{"count": 24}` → grows or shrinks the pool
(shrinking removes the highest-numbered relays), returns the same shape as `GET`.

`GET`, `ensure` and `scale` answer `200` with `{"enabled": false, "relays": []}`
when `warp_docker` is off; `action` answers `400` with
`{"error":{"code":"warp_relays_disabled",...}}`. Scaling reconciles the
containers first and then saves the new `warp_docker.count` and re-applies it,
so a grown relay is routable immediately.

## Scope

Not implemented on purpose: compose generation, the pool repo's `server.mjs`
router, `signal-writer.mjs`, `keep-cold.mjs`, systemd units, cloudflared
tunnels, and the `10.244.0.0/16` network. The gateway already speaks
`socks5h://` and already observes the upstream status codes those pieces exist
to detect.

Existing pinning keeps working unchanged: relays are ordinary `proxies`
entries, so `POST /api/debug/inference` with `relay.index` already targets one.

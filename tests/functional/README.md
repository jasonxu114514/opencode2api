# Functional tests

Black-box tests that drive the compiled `opencode2api` binary against scriptable
mock upstreams. Python standard library only (Python 3; Node for the i18n check).

| Suite | Command | Needs |
| --- | --- | --- |
| Tier 1 – gateway, admin API, WebUI | `tests/functional/run.sh` (`RACE=1` for a `-race` build) | Go, Python 3 |
| Tier 2 – Docker image and entrypoint | `tests/functional/run_container.sh` | Docker |

Pass a test id to run a subset, e.g. `tests/functional/run.sh test_functional.TestPool`.

Test ids follow the functional test plan: `CFG-*` configuration, `PRO-*` protocol
bridging, `POL-*` key pool, `ADM-*` admin API and WebUI, `TEL-*` telemetry.

See [SKIPPED.md](SKIPPED.md) for the cases the plan lists that these suites do not
prove, why each one is open, and what closing it needs.

Notes:

- The OpenCode capability catalog is a fixed https URL and cannot be mocked, so the
  harness serves mock models through the `models.protocols` override instead.
- Not covered here (need live endpoints or Linux privileges): WARP registration and
  exit failover, SOCKS/HTTP proxy health, OAuth device flow and token refresh, and
  Bun TLS fingerprinting.

`test_prs.py` holds feature tests for open upstream PRs (hidden models, model fallback,
stream budget, gateway hardening, error-body bound, Responses custom tool history,
Cloudflare client IP). They fail on a tree without the feature by design. Run with
`tests/functional/run.sh test_prs`. For PR branches cut from an older base, set
`OPENCODE2API_DROP_FIELDS=keys_direct` so the harness config is accepted.

`test_live.py` (Tier 3) talks to the real Zen/Go upstream: `OPENCODE_LIVE_KEY=<key> tests/functional/run.sh test_live`.
It skips without the variable, skips on an exhausted free quota, and never writes the key anywhere but the gateway's temp config.

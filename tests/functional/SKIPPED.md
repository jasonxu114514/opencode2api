# Skipped and partially covered tests

Companion to [README.md](README.md). It lists every case from the functional test
plan that the committed suites do **not** prove, why not, and what a follow-up
needs. Nothing here is a known product bug; it is a statement of what the suites
do not cover.

Scope of what *is* proven: 35 Tier 1 tests (`test_functional.py`) against the
compiled binary plus a scriptable mock upstream, and 3 Tier 2 tests
(`test_container.py`) against the built image. Tier 1 is also clean with
`RACE=1`.

## Plan coverage

Statuses: **covered** – the behaviour the plan asks for is asserted.
**partial** – some of it is asserted, the rest is named in the gap table below.
**not covered** – nothing asserts it.

| ID | Plan case | Status | Test |
| --- | --- | --- | --- |
| CFG-01 | Cold start, example config bootstrap | covered | `test_cfg01_cold_start_from_example_config`, `test_cfg01_empty_volume_bootstraps_example_config` |
| CFG-02 | Placeholder and secret resolution, no leakage | covered | `test_cfg02_secrets_never_leak` |
| CFG-03 | Mutation and atomic persistence | covered | `test_cfg03_persistence_across_restart`, `test_cfg03_concurrent_writes_leave_valid_json` |
| CFG-04 | Invalid config rejection | covered | `test_cfg04_invalid_config_rejected`, `test_cfg04_admin_rejects_invalid_update_and_keeps_config` |
| CFG-05 | Server key enforcement | covered | `test_cfg05_server_key_enforcement`, `test_cfg05_revoked_key_rejected` |
| PRO-01 | Non-streaming round trip | covered | `test_pro01_nonstreaming_roundtrip` |
| PRO-02 | Alias resolution, unknown model | covered | `test_pro02_alias_and_unknown_model` |
| PRO-03 | Message collapsing, content blocks | partial | `test_pro03_message_content_blocks_forwarded` |
| PRO-04 | Prompt and tool schema shaping | partial | `test_pro04_tool_schema_roundtrip` |
| PRO-05 | Tool responses containing images | not covered | `test_pro05_tool_result_followup_forwarded` covers the text case only |
| PRO-06 | SSE streaming fidelity | covered | `test_pro06_sse_streaming`, `test_pro06_streaming_tool_call_deltas` |
| PRO-07 | First-event gating and failover | covered | `test_pro07_pre_first_event_failure_is_retried`, `test_pro07_persistent_upstream_failure_returns_clean_error` |
| PRO-08 | Mid-stream resume and rotation | partial | `test_pro08_midstream_drop_does_not_hang_or_duplicate` |
| PRO-09 | Auto-continuation | not covered | – |
| PRO-10 | Title generation, client environment | partial | `test_pro10_client_environment_headers` (headers only) |
| POL-01 | Healthy pool rotation | partial | `test_pol01_round_trip_across_keys` |
| POL-02 | Cooldown on 429 | covered | `test_pol02_cooldown_on_429` |
| POL-03 | Abuse and ban detection | partial | `test_pol03_auth_failure_key_not_retried_in_tight_loop` (401 path, not the abuse signature) |
| POL-04 | Health probes and availability | not covered | – |
| POL-05 | OAuth discovery, enrolment, refresh | not covered | – |
| POL-06 | Model discovery, cache, pricing | partial | `test_pol06_discovery_outage_keeps_serving` |
| NET-01 | Bun transport and dialer | not covered | – |
| NET-02 | Proxy routing and health | not covered | – |
| NET-03 | WARP pool and exit failover | not covered | – |
| ADM-01 | Admin auth and session boundary | covered | `test_adm01_every_protected_route_requires_session` (all 35 protected API routes in `internal/admin/server.go:65-100`), `test_adm01_login_logout_and_csrf`, `test_adm01_login_bruteforce_is_limited` |
| ADM-02 | Admin CRUD takes runtime effect | partial | `test_adm02_runtime_effect_without_restart`, `test_adm02_rotation_quotas_availability_endpoints` |
| ADM-03 | Web UI and log stream | partial | `test_adm03_webui_assets_and_locales`, `test_adm03_i18n_dictionaries_are_consistent`, `test_adm03_log_stream_reports_requests` |
| TEL-01 | Metrics, log rotation, panic recovery | partial | `test_tel01_monitor_counts_and_errors`, `test_tel01_logfile_written` |

## Conditional skips in the committed code

These are the only tests that can report `skipped` rather than `ok`, and only
when their prerequisite tooling is absent. None of them skipped in the local run
that the commit was made from.

| Test | Condition | Message |
| --- | --- | --- |
| `test_adm03_i18n_dictionaries_are_consistent` | `node` not on `PATH` | `node not installed` |
| every test in `test_container.py` | `OPENCODE2API_IMAGE` unset or `docker` absent (class-level `skipUnless`) | – |

## Gaps, why they are open, and how to close them

### Blocked by the fixed OpenCode catalog URL

`internal/models/discovery.go:24` pins the capability catalog to
`https://models.opencode.ai/api.json`. `internal/gateway/refresh.go:250` and
`:257` always fetch that constant, and `internal/models/pricing.go:27` uses the
same URL for pricing metadata. There is no config key or environment variable to
redirect it, so the harness cannot feed the gateway a synthetic catalog. The
visible effect: a model the catalog does not describe is refused with
`410 retired or unavailable` (`internal/gateway/gateway.go:340`), which is why
the suites declare their mock models through the supported
`models.protocols` override instead.

Consequences, in rough order of cost to fix:

| Gap | What the plan expects | What is missing |
| --- | --- | --- |
| PRO-02 (deep) | Alias routes to the target upstream model and the alias is echoed | The alias path is asserted, but only once the live catalog answers. Off the network the alias still resolves; the test asserts `wait_exposed()` first, so CI without egress reports a failure rather than a vacuous pass. |
| POL-06 (pricing) | Catalog reflects live availability *and pricing* | Only "the last good catalog keeps serving during an outage" is asserted. Pricing metadata comes from the same pinned URL, so cost fields are never checked. |
| POL-04 | Background and manual probes mark models unavailable and restore them | Needs a catalog entry classified as free. Free classification is the name rule `isFreeModel` (`internal/models/catalog.go:538`, ID contains `free`), so a mock named `mock-free-model` plus `anonymous: true` and `models.active_probes: true` would exercise `probeFreeModel` (`internal/gateway/probe.go:106`) and `GET /api/models/availability`. Feasible without touching product code, roughly half a day including the anonymous-lane mock. |
| POL-03 (true abuse path) | Quarantine on an abuse or suspension signature | The suite proves the 401 path only. The real detector matches upstream prose (`internal/gateway/abuse.go`, e.g. `Forbidden, OpenCode Free Model Gateway Detect Abuse Traffic`) on the anonymous/free lane. Mockable today: return that body from the mock and assert the lane is parked rather than retried in a loop. Roughly an hour. |
| ADM-02 (`/api/models/probe`, `/api/models/restore`, `/api/models/manual`) | Mutations take runtime effect | All three reject unknown models (`internal/gateway/availability.go:46`), so they need the free-model setup above. |

The one product change that would unlock most of this is a test seam for the
catalog URL (config key or `OPENCODE2API_CAPABILITIES_URL`). That is a source
change, so it was left out of a "commit what's working" pass.

### Blocked by hard-pinned OAuth endpoints

`internal/oauth/client.go:20` pins the console to `https://opencode.ai/console`
and `officialURL` (`internal/oauth/client.go:427`) rejects any URL that is not
exactly `https` + hostname `opencode.ai` + port 443, with the same check applied
to discovery results (`internal/oauth/discovery.go:128`). A local mock IdP is
therefore unreachable by design.

Open cases: **POL-05** end to end (device start, poll, token exchange, persist,
refresh before expiry, singleflight coalescing) and the admin OAuth routes
(`POST /api/{go,zen}/auth/start`, `/poll`, `DELETE /api/{go,zen}/auth`,
`DELETE /api/{go,zen}/connection`).

To close it you need one of:

1. a scheduled workflow with real test credentials (the plan's Tier 3 gate), or
2. a build tag or injectable base URL in `oauth.Client`, which makes the whole
   flow testable in-process. Option 2 is a product change and should be argued
   on its own merits, since `officialURL` exists precisely to stop a config from
   pointing OAuth at an attacker's host.

### Blocked by external services or privileges

| Gap | Blocker | Nearest achievable version |
| --- | --- | --- |
| NET-03 WARP registration and exit failover | `internal/warp/registrar.go:61` pins `https://api.cloudflareclient.com/v0i1909051800`; no override exists. Registration is a WireGuard key exchange, and the exit bind needs non-local IPv6 source addresses, i.e. `IPV6_FREEBIND` (`internal/warp/freebind_linux.go:15`) or `net.ipv6.ip_nonlocal_bind`, so it also needs a privileged runner. | Unit-level only: assert `freebindControl` is the no-op stub on non-Linux (`internal/warp/freebind_other.go:9`) and returns the setsockopt error on Linux when the socket option is denied. Neither needs Cloudflare. |
| NET-01 Bun TLS and header fingerprint | `internal/httpx/bun_dial.go:34` replays a captured Bun ClientHello (`JA4 t13d1713h1`, no GREASE, `http/1.1` as the only ALPN). Proving it needs a TLS listener that logs the raw ClientHello and a CA the client trusts, so the runner must inject a root certificate; the suite currently asserts only the outbound headers that a normal mock can see. | A test with a local TLS server whose CA is passed to the process through `SSL_CERT_FILE`, then assert ALPN `http/1.1` and the header order the existing PRO-01 test already reads. |
| NET-02 proxy routing and health | Not blocked in principle — `gateway/proxy_check.go:62` probes `<upstream>/v1/models` through the configured proxy, which can be a local `http://127.0.0.1:<port>` entry. It is simply not written yet: a CONNECT-capable mock proxy plus `POST /api/proxies/check` for a live and a dead proxy. Expect roughly two hours, and note the proxy list is treated as secret material so the assertions must not echo it. |
| Live gates for `NET-02`, `NET-03` and real OAuth | Need real credentials and outbound network. | Belongs in the plan's Tier 3 `workflow_dispatch`/scheduled job, which does not exist yet — see "Environment blockers" below. |

### Feasible now, just not written

Ranked by value per hour.

1. **PRO-09 auto-continuation.** `internal/gateway/gateway.go:400` arms the
   continuation path only for `stream: true`, Chat protocol, and
   `retry.stream_resume_enabled: true`. The suite always leaves that flag off, so
   `internal/gateway/continue.go` and `internal/protocol/stream_resume.go` are
   completely unexercised. Recipe: enable the flag, make the mock emit two frames
   then drop the socket, and assert the client sees the remainder without
   repeated text and exactly one `[DONE]`. Same harness feature the existing
   `drop_after` mock knob already provides, so this is the cheapest real gap to
   close.
2. **PRO-10 title generation.** `internal/gateway/title.go:150` answers locally
   when the upstream refuses a title request with 429 or never answers
   (`internal/gateway/upstream.go:672`). Recipe: send a body that
   `isTitleGenerationRequest` (`internal/gateway/title.go:65`) recognises, have
   the mock return 429, assert a synthesized title comes back, the monitor does
   not count it as an upstream error, and later turns in the same session are
   unaffected.
3. **PRO-05 images in tool results.** `internal/protocol/tool_images.go` only
   rewrites tool results that carry image parts, and that shape exists in the
   Responses and Anthropic dialects (`input_image`, or Anthropic `image`), not in
   Chat. Recipe: `POST /v1/messages` with a `tool_result` whose content is
   `[{type:"image", source:{type:"base64", ...}}]`, plus the Responses
   equivalent, then assert the image survives into the upstream body in the
   target representation. Also worth asserting the documented error when a
   non-image part is mixed in.
4. **POL-01 distribution and rotation state.** The current test only proves the
   pool's requests stay inside the configured keys. Extend it to assert spread
   across all three keys for distinct sessions, and read `GET /api/rotation` /
   `internal/rotation/state.go` state to prove generation and current-model
   updates.
5. **PRO-04 v1 versus v2 shaping.** The suite checks tool schema round-tripping on
   the v1 `/zen` lane. It does not compare the shaped system prompt or tool
   profile between the v1 and v2 lanes, i.e. `internal/gateway/opencode_prompt.go`
   against `opencode_prompt_v1.txt` / `_v2.txt` and `opencode_tools*.json`, nor
   the `upstream.prompt_environment` substitution beyond the header assertions in
   PRO-10.
6. **ADM-02 remaining mutations.** `POST /api/config/reload`,
   `POST /api/config/reveal`, `PUT /api/account`, `PUT /api/rotation`,
   `POST /api/rotation/current`, `POST /api/proxies/check` and
   `POST /api/debug/inference` are covered as "rejects unauthenticated" only.
   `PUT /api/account` in particular drops every session and should be asserted to
   do so; `POST /api/debug/inference` is the Playground path and has its own
   telemetry bucket (`telemetry.PlaygroundServerKey`).
7. **TEL-01 panic recovery and log rotation.** `telemetry.Recover`
   (`internal/telemetry/recovery.go`) is provable only from inside the process.
   `fault_injection.py` (seeded, 732 requests: 392 across the four inference
   routes using truncated, empty and non-UTF-8 bodies, wrong types for `model`,
   `messages`, `tools`, `stream`, `max_tokens`, `temperature`, `tool_choice` and
   `response_format`, tool calls with non-string ids and truncated `arguments`,
   NUL and RTL control characters; 340 across every mutating admin route) is a
   reachability probe rather than a suite member, and reports
   `requests=732 alive=True request_panic=0 unexpected_5xx=0`. The process stays
   up and `request_panic` never appears in the log; the only 5xx are 17 ×
   `503 rotation_unavailable` for the built-in `sota` group, which is the
   documented answer when no model in that group is available. The recover path
   therefore exists but is unreachable from outside, and proving it needs a Go
   unit test that panics a handler directly. Size-based log rotation is the same
   story: `logFileLimit = 32 MiB` (`internal/telemetry/logfile.go:13`, `.1`
   backup) would need 32 MiB of log volume to trigger, which is impractical to
   drive from outside. Both belong in Go unit tests against the package, not in
   this harness.
8. **ADM-03 real browser assertions.** The suite walks every asset referenced by
   `index.html` and resolves local `import` chains (all 9 page modules load), and
   it checks the dictionaries with Node. It never runs a browser, so "no JS
   console errors", the runtime locale switch (`i18n.setLocale`) and
   `theme.js` behaviour are unproven. Needs the plan's Playwright stage.
9. **PRO-08 rotation mid-stream.** Only the drop-and-stop case is asserted.
   Rotating to a second credential partway through a stream, and the
   `rotation_stream.go` path, are not.

### Deliberately excluded

- **Translation completeness for `vi` and `it`.** Both dictionaries are missing
  the same 98 keys that `en` defines, so those strings fall back to the authored
  Chinese. `i18n_check.js` therefore asserts that no locale has keys unknown to
  `en` and that every key referenced from `index.html` or a page module exists in
  `en`. Turning the 98-key gap into a CI failure is a real decision for the
  maintainers, not a test gap: it would red the pipeline on day one. The
  follow-up is to fill the two dictionaries and then tighten the check to
  "same key set as en".
- **`docker compose up` of `compose.yaml`.** The shipped compose file pulls
  `ghcr.io/jasonxu114514/opencode2api` by tag, which this repository's CI has no
  business depending on. The container suite reproduces the same guarantees with
  the locally built image, the same read-only rootfs, the same `no-new-privileges`
  setting and the same `CONFIG_SEED_PATH` mechanism.
- **`IP_FREEBIND` behaviour outside WARP.** The gateway only installs the
  freebind control on the WARP exit bind, so it is covered under NET-03 rather
  than as its own case.

## Environment blockers (not test gaps)

- **GitHub Actions is disabled on this fork.** `maurerr/opencode2api` is a fork of
  `jasonxu114514/opencode2api` and `GET /repos/.../actions/permissions` returns
  `{"enabled": false}`. The two jobs added to
  `.github/workflows/checks.yml` (`functional`, `container`) have never run on
  GitHub; only `go vet`, `gofmt -l .`, `RACE=1 tests/functional/run.sh` and
  `tests/functional/run_container.sh` were run, locally, before the commit.
- **Tier 3 live gate does not exist yet.** The plan's third stage (scheduled or
  `workflow_dispatch`, real OAuth refresh, `NET-02`, `NET-03`) has no workflow
  file. Creating it is pointless while Actions is off.
- **Docker build needs a proxy in this environment.** The image build reaches
  `proxy.golang.org`, which is unreachable directly here:
  `DOCKER_BUILD_ARGS="--network host --build-arg HTTPS_PROXY=http://localhost:3128 --build-arg HTTP_PROXY=http://localhost:3128"`.
  On a normal runner no `DOCKER_BUILD_ARGS` are required.
- **No live credentials of any kind were used.** No Zen or Go key, no OAuth
  token, no WARP registration, no outbound inference call.

## Update: gaps closed in `test_skipped.py`

| ID | Now | Notes |
| --- | --- | --- |
| PRO-09 | covered | Needs the anonymous lane **and a second exit**: the failed exit is excluded from the continuation, so with one exit the stream ends with an error (also asserted). The harness uses two local CONNECT proxies. |
| PRO-10 | covered, 1 known failure | 429 on a title request yields a synthesized title (stream form). The non-streaming form returns `502 unsupported upstream response` on the anonymous lane: the synthesized JSON is passed through the forced-stream collapse (`gateway.go:543`). Marked `expectedFailure`. |
| PRO-05 | covered | Anthropic `tool_result` and Responses `function_call_output` images reach the Chat upstream; malformed image parts are rejected with 400. |
| POL-01 | covered | Distinct sessions use every key; one session is sticky. |
| POL-03 | covered | Abuse 403 is not retried in a loop and the exit is parked; the shape-gate 403 is not treated as abuse. |
| POL-04 | covered | Needs a model the **live** catalog describes (non-deprecated free model); the tests pick one from `models.opencode.ai` and skip when it is unreachable. The probe endpoint ignores its body and sweeps all automatic models, so tests poll `/api/models/availability`. A 500 does not disable a model; `model_not_found` does; restore re-enables it. |
| ADM-02 | partial to covered | `PUT /api/account` drops sessions and the old password, `config/reload`, `config/reveal` and unknown-model handling. `POST /api/models/probe` with an unknown model returns 200 with an empty list (it does not reject, unlike restore and manual). |
| NET-02 | covered | CONNECT-capable mock proxy; live versus dead proxy check, inference through the proxy, proxy credentials never in the config API or logs. |

Also: the anonymous lane is reachable without product changes via `upstream.anonymous`.
`fault_injection.py` was run three times: `requests=732 alive=True request_panic=0 unexpected_5xx=0`.
The container suite (3 tests) passes; the harness now picks Docker-publishable ports (WSL/Docker Desktop reservations differ from what Python can bind) and lets the kernel assign the mock port.

## Reproducing

```sh
tests/functional/run.sh                 # Tier 1, 35 tests, ~40s
RACE=1 tests/functional/run.sh          # same, race detector on, ~90s
tests/functional/run_container.sh       # Tier 2, 3 tests, needs docker
tests/functional/run.sh test_functional.TestPool   # one class or method
```

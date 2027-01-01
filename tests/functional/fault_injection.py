#!/usr/bin/env python3
"""Ad-hoc fault injection against a running gateway. Not part of the suites and not in CI.

Sends malformed and wrongly typed payloads to every inference route and every
mutating admin route, then asserts the process is still alive and never panicked.
It is a reachability probe for telemetry.Recover, not a fuzzer with shrinking:
see SKIPPED.md, "TEL-01 panic recovery and log rotation".

    go build -ldflags "-X main.version=test" -o /tmp/opencode2api ./cmd/opencode2api
    OPENCODE2API_BIN=/tmp/opencode2api python3 tests/functional/fault_injection.py
"""
import json
import os
import random
import sys

from harness import Gateway, Mock

SEED = 7
INFERENCE = ("/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/systemone")
MUTATING_ADMIN = ("/api/config", "/api/rotation", "/api/account", "/api/api-keys", "/api/model-quotas",
                  "/api/proxies/check", "/api/config/reload", "/api/config/reveal", "/api/debug/inference",
                  "/api/models/probe", "/api/models/restore", "/api/models/manual", "/api/rotation/current",
                  "/api/go/auth/start", "/api/go/auth/poll", "/api/zen/auth/start", "/api/go/connection")
SCALARS = [None, True, 0, -1, 1e308, "", "x", [], {}, {"a": 1}, [[[[]]]], "\x00", "💥" * 50, "‮", "a" * 70000]
RAW = [b"", b"{", b"null", b"[]", b"true", b"\xff\xfe", b'{"model": ', b'{"model":null}']


def main():
    random.seed(SEED)
    mock, gateway = Mock(), Gateway(mock=Mock())
    try:
        gateway.start()
        gateway.wait_models()
        gateway.login()
        sent, unexpected = 0, []
        for path in INFERENCE:
            for body in RAW:
                sent += 1
                check(gateway.call("POST", path, body), path, None, unexpected)
            for _ in range(90):
                body = {"model": random.choice(["mock-model", "", "free-x", "sota", None] + SCALARS)}
                for field in ("messages", "input", "tools", "stream", "max_tokens", "temperature", "tool_choice", "response_format"):
                    if random.random() < 0.35:
                        body[field] = random.choice(SCALARS)
                messages = []
                for _ in range(random.randint(0, 4)):
                    message = {"role": random.choice(["user", "assistant", "system", "tool", None, 3])}
                    if random.random() < 0.6:
                        message["content"] = random.choice(SCALARS + [[{"type": "text"}, {"type": "image_url"},
                                                                       {"type": "image_url", "image_url": random.choice(SCALARS)}]])
                    if random.random() < 0.5:
                        message["tool_calls"] = random.choice([SCALARS, [{"id": 1, "function": {"arguments": "{"}}]])
                    if random.random() < 0.4:
                        message["tool_call_id"] = random.choice(SCALARS)
                    messages.append(message)
                body["messages"] = messages
                sent += 1
                check(gateway.call("POST", path, body, timeout=25), path, body, unexpected)
        for path in MUTATING_ADMIN:
            for body in RAW[:4] + SCALARS:
                sent += 1
                check(gateway.admin("POST", path, body), "POST " + path, body, unexpected)
            sent += 1
            check(gateway.admin("GET", path), "GET " + path, None, unexpected)
        log = gateway.logs()
        print(f"requests={sent} alive={gateway.proc.poll() is None} "
              f"request_panic={log.count('request_panic')} unexpected_5xx={len(unexpected)}")
        for line in unexpected:
            print(line)
        assert gateway.proc.poll() is None, "gateway exited"
        assert "request_panic" not in log, "handler panicked"
        assert not unexpected, "unexpected 5xx (503 rotation_unavailable is allowed)"
    finally:
        gateway.cleanup()
        mock.close()


def check(response, where, body, unexpected):
    # The built-in sota rotation group has no available model against a mock
    # catalog, so its 503 is the documented answer rather than a fault.
    if response.status >= 500 and "rotation_unavailable" not in response.text:
        unexpected.append(f"{where} -> {response.status} {response.text[:160]} "
                          f"{json.dumps(body, default=str)[:300] if body is not None else ''}")


if __name__ == "__main__":
    sys.exit(main())

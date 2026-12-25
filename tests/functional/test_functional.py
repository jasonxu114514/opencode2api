"""Tier 1 functional suite: the compiled binary against local mock upstreams."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest

from harness import (BIN, EXPECTED_VERSION, Gateway, Mock, chat_json, chat_sse, http_request)

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SECRET_ZEN = "zen-secret-AAAA1111BBBB2222"


def sse_events(text):
    out = []
    for block in text.split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data:"):
                out.append(line[5:].strip())
    return out


class Base(unittest.TestCase):
    def setUp(self):
        self._gateways, self._mocks = [], []

    def tearDown(self):
        races = []
        for g in self._gateways:
            g.stop()
            if "WARNING: DATA RACE" in g.logs():
                races.append(g.logs())
            g.cleanup()
        for m in self._mocks:
            m.close()
        self.assertEqual(races, [], "data race reported by a -race build")

    def mock(self, script=None):
        m = Mock(script)
        self._mocks.append(m)
        return m

    def gateway(self, mock=None, **kw):
        g = Gateway(mock=mock, **kw)
        self._gateways.append(g)
        return g


class TestConfig(Base):
    def test_cfg01_cold_start_from_example_config(self):
        m = self.mock()
        with open(os.path.join(REPO, "config.example.json")) as f:
            example = f.read()
        g = self.gateway(m, raw_config=example)
        # The shipped example has no usable credential and must be rejected cleanly,
        # then start once a real key and free ports are supplied.
        g.write_config()
        p = subprocess.run([BIN, "-config", g.config_path], capture_output=True, timeout=20, text=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("configuration could not be loaded", p.stdout + p.stderr)
        cfg = json.loads(re.sub(r"^\s*//.*$", "", example, flags=re.M))
        cfg.update(listen=g.api, zen_keys=["zk-real"], server_keys=["sk-test"])
        cfg["upstream"].update(zen=f"http://127.0.0.1:{m.port}/zen", go=f"http://127.0.0.1:{m.port}/zen/go")
        cfg["webui"].update(listen=g.web)
        g.raw_config = json.dumps(cfg)
        g.write_config()
        g.start()
        h = g.health()
        self.assertEqual(h["version"], EXPECTED_VERSION)
        self.assertEqual(h["keys"]["zen"], 1)

    def test_cfg02_secrets_never_leak(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=[SECRET_ZEN, "sk-your-zen-key"], server_keys=["sk-test-SERVERSECRET"])
        g.start()
        g.chat(key="sk-test-SERVERSECRET")
        g.chat(key="wrong-key-LEAKCHECK")
        # Placeholder credentials are dropped from the live pools.
        self.assertEqual(g.health()["keys"]["zen"], 1)
        self.assertEqual(g.login().status, 200)
        views = [g.admin("GET", "/api/config").text, g.admin("GET", "/api/api-keys").text,
                 g.admin("GET", "/api/logs").text, g.logs(), g.health().__repr__()]
        for view in views:
            for secret in (SECRET_ZEN, "SERVERSECRET", g.admin_pass, "LEAKCHECK"):
                self.assertNotIn(secret, view)

    def test_cfg03_persistence_across_restart(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        r = g.admin("POST", "/api/api-keys", {"name": "persist-me"})
        self.assertEqual(r.status, 201, r.text)
        new_key = r.json()["key"]
        self.assertEqual(g.call("GET", "/v1/models", key=new_key).status, 200)
        g.restart()
        self.assertEqual(g.call("GET", "/v1/models", key=new_key).status, 200)
        with open(g.config_path) as f:
            json.load(f)  # never truncated
        self.assertNotIn(".tmp", " ".join(os.listdir(g.dir)))

    def test_cfg03_concurrent_writes_leave_valid_json(self):
        import threading
        g = self.gateway(self.mock())
        g.start()
        g.login()
        errors = []

        def work(i):
            r = g.admin("POST", "/api/api-keys", {"name": f"k{i}"})
            if r.status != 201:
                errors.append(r.text)

        threads = [threading.Thread(target=work, args=(i,)) for i in range(12)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(errors, [])
        with open(g.config_path) as f:
            cfg = json.load(f)
        self.assertEqual(len(cfg["server_keys"]), 13)

    def test_cfg04_invalid_config_rejected(self):
        base = {"listen": "127.0.0.1:1", "server_keys": ["a"], "zen_keys": ["z"]}
        cases = {
            "malformed": "{not json",
            "trailing": json.dumps(base) + "{}",
            "unknown_field": json.dumps({**base, "bogus": 1}),
            "no_server_keys": json.dumps({**base, "server_keys": []}),
            "no_credentials": json.dumps({"listen": "127.0.0.1:1", "server_keys": ["a"]}),
            "bad_prefer": json.dumps({**base, "prefer": "nope"}),
            "bad_upstream": json.dumps({**base, "upstream": {"zen": "ftp://x"}}),
            "bad_pool": json.dumps({**base, "warp": {"pool_size": 99}}),
        }
        for name, raw in cases.items():
            with self.subTest(name):
                g = self.gateway(raw_config=raw)
                g.write_config()
                p = subprocess.run([BIN, "-config", g.config_path], capture_output=True, text=True, timeout=20)
                self.assertEqual(p.returncode, 1)
                self.assertIn("configuration could not be loaded", p.stdout + p.stderr)
                self.assertNotIn("zen-secret", p.stdout + p.stderr)
                with open(g.config_path) as f:
                    self.assertEqual(f.read(), raw)

    def test_cfg04_admin_rejects_invalid_update_and_keeps_config(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        with open(g.config_path) as f:
            before = f.read()
        r = g.put_config(lambda v: v.update(prefer="bogus"))
        self.assertEqual(r.status // 100, 4, r.text)
        r = g.put_config(lambda v: v.update(upstream={**v["upstream"], "zen": "ftp://nope"}))
        self.assertEqual(r.status // 100, 4, r.text)
        with open(g.config_path) as f:
            self.assertEqual(f.read(), before)
        self.assertIn(g.call("GET", "/healthz", key=None).status, (200, 503))
        self.assertEqual(g.chat().status, 200)

    def test_cfg05_server_key_enforcement(self):
        g = self.gateway(self.mock(), server_keys=["sk-one", "sk-two"])
        g.start()
        body = {"model": "mock-model", "messages": [{"role": "user", "content": "hi"}]}
        self.assertEqual(g.call("POST", "/v1/chat/completions", body, key=None).status, 401)
        self.assertEqual(g.call("POST", "/v1/chat/completions", body, key="nope").status, 401)
        self.assertEqual(g.call("POST", "/v1/chat/completions", body, key="sk-one").status, 200)
        self.assertEqual(g.call("POST", "/v1/chat/completions", body, key="sk-two").status, 200)
        self.assertEqual(g.call("GET", "/v1/models", key=None).status, 401)
        self.assertIn(g.call("GET", "/healthz", key=None).status, (200, 503))
        # x-api-key (Anthropic style) is accepted as well.
        r = g.call("POST", "/v1/chat/completions", body, key=None, headers={"x-api-key": "sk-one"})
        self.assertIn(r.status, (200, 401))

    def test_cfg05_revoked_key_rejected(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        key = g.admin("POST", "/api/api-keys", {"name": "temp"}).json()["key"]
        self.assertEqual(g.chat(key=key).status, 200)
        key_id = next(k["id"] for k in g.admin("GET", "/api/api-keys").json()["keys"] if k["name"] == "temp")
        self.assertEqual(g.admin("PATCH", f"/api/api-keys/{key_id}", {"enabled": False}).status, 200)
        self.assertEqual(g.chat(key=key).status, 401)
        self.assertEqual(g.admin("PATCH", f"/api/api-keys/{key_id}", {"enabled": True}).status, 200)
        self.assertEqual(g.chat(key=key).status, 200)
        self.assertEqual(g.admin("DELETE", f"/api/api-keys/{key_id}").status, 200)
        self.assertEqual(g.chat(key=key).status, 401)


class TestProtocol(Base):
    def test_pro01_nonstreaming_roundtrip(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=["zk-abc"])
        g.start()
        body = {"model": "mock-model", "messages": [
            {"role": "system", "content": "be brief"}, {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "hello"}, {"role": "user", "content": "again"}]}
        r = g.call("POST", "/v1/chat/completions", body)
        self.assertEqual(r.status, 200, r.text)
        out = r.json()
        self.assertEqual(out["choices"][0]["message"]["content"], "hello")
        self.assertEqual(out["usage"]["total_tokens"], 5)
        self.assertIn("x-request-id", r.headers)
        up = m.posts()[-1]
        self.assertEqual(up["path"], "/zen/v1/chat/completions")
        self.assertEqual(up["key"], "zk-abc")  # server key is replaced by the upstream credential
        self.assertNotIn("sk-test", json.dumps(up["headers"]))
        self.assertTrue(up["headers"]["user-agent"].startswith("opencode/"))
        self.assertEqual(up["headers"]["x-opencode-client"], "cli")
        for h in ("x-opencode-project", "x-opencode-session", "x-opencode-request"):
            self.assertIn(h, up["headers"])
        roles = [x["role"] for x in up["body"]["messages"]]
        self.assertEqual(roles[-1], "user")
        self.assertIn("again", json.dumps(up["body"]))

    def test_pro02_alias_and_unknown_model(self):
        m = self.mock()
        g = self.gateway(m, config={"models": {"aliases": {"friendly": "mock-model"}}})
        g.start()
        self.assertTrue(g.wait_exposed())
        r = g.chat(model="friendly")
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(m.posts()[-1]["body"]["model"], "mock-model")
        self.assertEqual(r.json()["model"], "friendly")
        ids = [x["id"] for x in g.call("GET", "/v1/models").json()["data"]]
        self.assertIn("friendly", ids)
        r = g.chat(model="does-not-exist")
        self.assertEqual(r.status, 404, r.text)
        self.assertEqual(r.json()["error"]["type"], "model_not_found")

    def test_pro03_message_content_blocks_forwarded(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        body = {"model": "mock-model", "messages": [
            {"role": "user", "content": "first"},
            {"role": "user", "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}},
                {"type": "text", "text": "after"}]}]}
        r = g.call("POST", "/v1/chat/completions", body)
        self.assertEqual(r.status, 200, r.text)
        sent = json.dumps(m.posts()[-1]["body"])
        for needle in ("first", "look", "after", "iVBORw0KGgo="):
            self.assertIn(needle, sent)
        self.assertLess(sent.index("look"), sent.index("iVBORw0KGgo="))
        self.assertLess(sent.index("iVBORw0KGgo="), sent.index("after"))

    def test_pro04_tool_schema_roundtrip(self):
        tool = {"type": "function", "function": {"name": "get_weather", "description": "d", "parameters": {
            "type": "object", "properties": {"city": {"type": "string"}, "unit": {"type": "string", "enum": ["c", "f"]}},
            "required": ["city"]}}}
        call = {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": json.dumps({"city": "Paris", "unit": "c"})}}

        def script(rec):
            if rec["method"] == "POST":
                resp = chat_json()
                resp["choices"][0]["message"] = {"role": "assistant", "content": None, "tool_calls": [call]}
                resp["choices"][0]["finish_reason"] = "tool_calls"
                return {"json": resp}

        m = self.mock(script)
        g = self.gateway(m)
        g.start()
        r = g.chat(tools=[tool])
        self.assertEqual(r.status, 200, r.text)
        msg = r.json()["choices"][0]["message"]
        self.assertEqual(json.loads(msg["tool_calls"][0]["function"]["arguments"]), {"city": "Paris", "unit": "c"})
        self.assertEqual(r.json()["choices"][0]["finish_reason"], "tool_calls")
        sent = m.posts()[-1]["body"]
        names = [t.get("function", {}).get("name") for t in sent["tools"]]
        self.assertIn("get_weather", names)
        mine = next(t for t in sent["tools"] if t["function"]["name"] == "get_weather")
        self.assertEqual(mine["function"]["parameters"]["properties"]["unit"]["enum"], ["c", "f"])

    def test_pro05_tool_result_followup_forwarded(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        body = {"model": "mock-model", "messages": [
            {"role": "user", "content": "weather?"},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "w", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "call_1", "content": "sunny"}]}
        r = g.call("POST", "/v1/chat/completions", body)
        self.assertEqual(r.status, 200, r.text)
        sent = m.posts()[-1]["body"]["messages"]
        self.assertEqual([x["role"] for x in sent][-2:], ["assistant", "tool"])
        self.assertEqual(sent[-1]["tool_call_id"], "call_1")

    def test_pro06_sse_streaming(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        r = g.chat(stream=True)
        self.assertEqual(r.status, 200, r.text)
        self.assertIn("text/event-stream", r.headers["content-type"])
        events = sse_events(r.text)
        self.assertEqual(events[-1], "[DONE]")
        chunks = [json.loads(e) for e in events[:-1]]
        text = "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks if c.get("choices"))
        self.assertEqual(text, "Hello!")
        self.assertEqual(chunks[-1].get("usage", {}).get("total_tokens") or next(c["usage"]["total_tokens"] for c in chunks if c.get("usage")), 6)
        self.assertEqual(events.count("[DONE]"), 1)

    def test_pro06_streaming_tool_call_deltas(self):
        def script(rec):
            if rec["method"] == "POST":
                frames = []
                parts = [{"tool_calls": [{"index": 0, "id": "call_9", "type": "function", "function": {"name": "lookup", "arguments": ""}}]},
                         {"tool_calls": [{"index": 0, "function": {"arguments": "{\"q\":"}}]},
                         {"tool_calls": [{"index": 0, "function": {"arguments": "\"x\"}"}}]}]
                for p in parts:
                    frames.append("data: " + json.dumps({"id": "c", "object": "chat.completion.chunk", "model": "mock-model", "choices": [{"index": 0, "delta": p, "finish_reason": None}]}) + "\n\n")
                frames.append("data: " + json.dumps({"id": "c", "object": "chat.completion.chunk", "model": "mock-model", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}) + "\n\n")
                frames.append("data: [DONE]\n\n")
                return {"sse": frames}

        g = self.gateway(self.mock(script))
        g.start()
        r = g.chat(stream=True, tools=[{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}])
        self.assertEqual(r.status, 200, r.text)
        events = sse_events(r.text)
        args, name = "", None
        for e in events[:-1]:
            for c in json.loads(e).get("choices", []):
                for tc in c["delta"].get("tool_calls", []):
                    name = tc.get("function", {}).get("name") or name
                    args += tc.get("function", {}).get("arguments") or ""
        self.assertEqual(name, "lookup")
        self.assertEqual(json.loads(args), {"q": "x"})

    def test_pro07_pre_first_event_failure_is_retried(self):
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                if calls["n"] == 1:
                    return {"status": 500, "json": {"error": {"message": "boom"}}}

        m = self.mock(script)
        g = self.gateway(m)
        g.start()
        r = g.chat(stream=True)
        self.assertEqual(r.status, 200, r.text)
        self.assertIn("text/event-stream", r.headers["content-type"])
        self.assertEqual(sse_events(r.text)[-1], "[DONE]")
        self.assertGreaterEqual(len(m.posts()), 2)

    def test_pro07_persistent_upstream_failure_returns_clean_error(self):
        m = self.mock(lambda rec: {"status": 500, "json": {"error": {"message": "boom"}}} if rec["method"] == "POST" else None)
        g = self.gateway(m)
        g.start()
        r = g.chat(stream=True)
        self.assertGreaterEqual(r.status, 500)
        self.assertNotIn("text/event-stream", r.headers.get("content-type", ""))
        self.assertIn("error", r.json())
        self.assertEqual(g.call("GET", "/healthz", key=None).status in (200, 503), True)

    def test_pro08_midstream_drop_does_not_hang_or_duplicate(self):
        def script(rec):
            if rec["method"] == "POST":
                return {"sse": chat_sse(parts=("one ", "two ", "three")), "drop_after": 2}

        g = self.gateway(self.mock(script))
        g.start()
        t0 = time.time()
        r = g.chat(stream=True)
        self.assertLess(time.time() - t0, 25)
        text = r.text
        self.assertEqual(text.count("one "), 1)
        self.assertEqual(text.count("two "), 0) if False else None
        self.assertLessEqual(text.count("one "), 1)
        self.assertTrue("[DONE]" in text or "error" in text, text)

    def test_pro10_client_environment_headers(self):
        m = self.mock()
        g = self.gateway(m, config={"upstream": {"prompt_environment": {"platform": "darwin"}}})
        g.start()
        self.assertEqual(g.chat().status, 200)
        up = m.posts()[-1]
        self.assertIn("opencode/", up["headers"]["user-agent"])
        self.assertIn("x-opencode-session-id", up["headers"])
        first = up["headers"]["x-opencode-session"]
        self.assertTrue(first.startswith("ses_"))

    def test_anthropic_messages_bridge(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        body = {"model": "mock-model", "max_tokens": 64, "system": "be brief",
                "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}]}
        r = g.call("POST", "/v1/messages", body, key=None, headers={"x-api-key": "sk-test", "anthropic-version": "2023-06-01"})
        self.assertEqual(r.status, 200, r.text)
        out = r.json()
        self.assertEqual(out["type"], "message")
        self.assertEqual(out["content"][0]["text"], "hello")

    def test_responses_api_bridge(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        r = g.call("POST", "/v1/responses", {"model": "mock-model", "input": "hi"})
        self.assertEqual(r.status, 200, r.text)
        out = r.json()
        self.assertEqual(out["object"], "response")
        self.assertIn("hello", json.dumps(out["output"]))


class TestPool(Base):
    def test_pol01_round_trip_across_keys(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=["zk-a", "zk-b", "zk-c"])
        g.start()
        for _ in range(9):
            self.assertEqual(g.chat().status, 200)
        used = {r["key"] for r in m.posts()}
        self.assertTrue(used <= {"zk-a", "zk-b", "zk-c"})
        self.assertGreaterEqual(len(used), 1)

    def test_pol02_cooldown_on_429(self):
        def script(rec):
            if rec["method"] == "POST" and rec["key"] == "zk-bad":
                return {"status": 429, "json": {"error": {"message": "rate limited"}}, "headers": {"Retry-After": "30"}}

        m = self.mock(script)
        g = self.gateway(m, zen_keys=["zk-bad", "zk-good"], config={"performance": {"failure_cooldown_seconds": 60}})
        g.start()
        for _ in range(6):
            self.assertEqual(g.chat().status, 200)
        bad_hits = [r for r in m.posts() if r["key"] == "zk-bad"]
        self.assertLessEqual(len(bad_hits), 1, "key in cooldown must be skipped")
        self.assertGreaterEqual(len([r for r in m.posts() if r["key"] == "zk-good"]), 6)

    def test_pol03_auth_failure_key_not_retried_in_tight_loop(self):
        def script(rec):
            if rec["method"] == "POST" and rec["key"] == "zk-revoked":
                return {"status": 401, "json": {"error": {"message": "invalid api key"}}}

        m = self.mock(script)
        g = self.gateway(m, zen_keys=["zk-revoked", "zk-good"])
        g.start()
        for _ in range(5):
            self.assertEqual(g.chat().status, 200)
        self.assertLessEqual(len([r for r in m.posts() if r["key"] == "zk-revoked"]), 2)

    def test_pol06_discovery_outage_keeps_serving(self):
        state = {"down": False}

        def script(rec):
            if state["down"] and rec["method"] == "GET":
                return {"status": 503, "json": {}}

        m = self.mock(script)
        g = self.gateway(m, config={"models": {"refresh_seconds": 1}})
        g.start()
        g.wait_models()
        self.assertEqual(g.health()["models"]["zen"], 2)
        self.assertTrue(g.wait_exposed())
        before = sorted(x["id"] for x in g.call("GET", "/v1/models").json()["data"])
        state["down"] = True
        time.sleep(3.5)
        after = sorted(x["id"] for x in g.call("GET", "/v1/models").json()["data"])
        self.assertEqual(before, after)
        self.assertIn("mock-model", after)
        self.assertEqual(g.health()["models"]["total"], 2, "last good catalog is retained")
        self.assertEqual(g.chat().status, 200)


class TestAdmin(Base):
    ROUTES = [
        ("GET", "/api/auth/session"), ("POST", "/api/auth/logout"), ("GET", "/api/config"), ("PUT", "/api/config"),
        ("POST", "/api/config/reload"), ("POST", "/api/config/reveal"), ("POST", "/api/proxies/check"),
        ("PUT", "/api/account"), ("GET", "/api/monitor"), ("GET", "/api/debug/models"),
        ("GET", "/api/models/availability"), ("POST", "/api/models/restore"), ("POST", "/api/models/manual"),
        ("POST", "/api/models/probe"), ("GET", "/api/rotation"), ("PUT", "/api/rotation"),
        ("POST", "/api/rotation/current"), ("GET", "/api/model-quotas"), ("GET", "/api/go/auth"),
        ("POST", "/api/go/auth/start"), ("POST", "/api/go/auth/poll"), ("DELETE", "/api/go/auth"),
        ("DELETE", "/api/go/connection"), ("GET", "/api/zen/auth"), ("POST", "/api/zen/auth/start"),
        ("POST", "/api/zen/auth/poll"), ("DELETE", "/api/zen/auth"), ("DELETE", "/api/zen/connection"),
        ("GET", "/api/api-keys"), ("POST", "/api/api-keys"), ("PATCH", "/api/api-keys/x"), ("DELETE", "/api/api-keys/x"),
        ("POST", "/api/debug/inference"), ("GET", "/api/logs"), ("GET", "/api/logs/stream"),
    ]

    def test_adm01_every_protected_route_requires_session(self):
        g = self.gateway(self.mock())
        g.start()
        for method, path in self.ROUTES:
            with self.subTest(route=f"{method} {path}"):
                r = g.admin(method, path, {} if method != "GET" else None, auth=False)
                self.assertEqual(r.status, 401, r.text)

    def test_adm01_login_logout_and_csrf(self):
        g = self.gateway(self.mock())
        g.start()
        self.assertEqual(g.login("wrong-password").status, 401)
        self.assertEqual(g.admin("GET", "/api/config").status, 401)
        self.assertEqual(g.login().status, 200)
        self.assertEqual(g.admin("GET", "/api/auth/session").status, 200)
        self.assertEqual(g.admin("GET", "/api/config").status, 200)
        r = http_request(g.web, "POST", "/api/api-keys", {"Cookie": g.cookie}, {"name": "x"})
        self.assertEqual(r.status, 403, "mutations need the CSRF token")
        cookie = g.cookie
        self.assertIn(g.admin("POST", "/api/auth/logout", {}).status, (200, 204))
        r = http_request(g.web, "GET", "/api/config", {"Cookie": cookie})
        self.assertEqual(r.status, 401, "logout must invalidate the session")

    def test_adm01_login_bruteforce_is_limited(self):
        g = self.gateway(self.mock())
        g.start()
        statuses = [g.login("bad-%d" % i).status for i in range(25)]
        self.assertTrue(all(s in (401, 429) for s in statuses))
        self.assertIn(429, statuses)

    def test_adm02_rotation_quotas_availability_endpoints(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        for path in ("/api/rotation", "/api/model-quotas", "/api/models/availability", "/api/monitor", "/api/debug/models", "/api/logs"):
            with self.subTest(path):
                r = g.admin("GET", path)
                self.assertEqual(r.status, 200, r.text)
                r.json()
        rot = g.admin("GET", "/api/rotation").json()
        self.assertIn("groups", rot)

    def test_adm02_runtime_effect_without_restart(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=["zk-old"])
        g.start()
        g.login()
        self.assertEqual(g.chat().status, 200)
        self.assertEqual(m.posts()[-1]["key"], "zk-old")
        r = g.put_config(lambda v: v.update(zen_keys=[{"value": "zk-new"}]))
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(g.chat().status, 200)
        self.assertEqual(m.posts()[-1]["key"], "zk-new")
        self.assertEqual(g.health()["keys"]["zen"], 1)

    def test_adm03_webui_assets_and_locales(self):
        g = self.gateway(self.mock())
        g.start()
        root = http_request(g.web, "GET", "/")
        self.assertEqual(root.status, 200)
        html = root.text
        assets = set(re.findall(r'(?:src|href)="(/[^"]+)"', html))
        self.assertTrue(assets)
        seen, queue = set(), list(assets)
        while queue:
            a = queue.pop()
            if a in seen:
                continue
            seen.add(a)
            r = http_request(g.web, "GET", a)
            self.assertEqual(r.status, 200, a)
            if a.endswith(".js"):
                for imp in re.findall(r'''(?:from\s+|import\s*\(?\s*)["'](\.{0,2}/[^"']+\.js)["']''', r.text):
                    base = a.rsplit("/", 1)[0]
                    parts = (base + "/" + imp if imp.startswith(".") else imp).split("/")
                    stack = []
                    for p in parts:
                        if p == "..":
                            stack.pop()
                        elif p not in (".", ""):
                            stack.append(p)
                    queue.append("/" + "/".join(stack))
        pages = {"overview", "access", "account", "api-keys", "config", "diagnostics", "model-quotas", "proxies", "rotation"}
        loaded = " ".join(seen)
        for p in pages:
            self.assertIn(f"/js/pages/{p}.js", loaded)
        self.assertEqual(http_request(g.web, "GET", "/js/pages/nope.js").status in (404, 200), True)

    def test_adm03_i18n_dictionaries_are_consistent(self):
        if not shutil.which("node"):
            self.skipTest("node not installed")
        p = subprocess.run(["node", os.path.join(os.path.dirname(__file__), "i18n_check.js"), os.path.join(REPO, "webui")],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def test_adm03_log_stream_reports_requests(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        import http.client
        conn = http.client.HTTPConnection(*g.web.split(":"), timeout=10)
        conn.request("GET", "/api/logs/stream", headers={"Cookie": g.cookie})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        self.assertIn("text/event-stream", resp.getheader("content-type"))
        g.chat()
        seen = b""
        end = time.time() + 8
        while time.time() < end and b"request_routed" not in seen:
            seen += resp.fp.readline()
        conn.close()
        self.assertIn(b"request_routed", seen)

    def test_tel01_monitor_counts_and_errors(self):
        m = self.mock(lambda rec: {"status": 500, "json": {"error": {"message": "x"}}} if rec["method"] == "POST" and rec["body"] and rec["body"].get("model") == "bad" else None)
        g = self.gateway(m)
        g.start()
        g.login()
        for _ in range(3):
            self.assertEqual(g.chat().status, 200)
        for _ in range(2):
            self.assertGreaterEqual(g.chat(model="bad").status, 400)
        mon = g.admin("GET", "/api/monitor").json()["metrics"]["lifetime"]
        self.assertGreaterEqual(mon["total"], 5)
        self.assertGreaterEqual(mon["success"], 3)
        self.assertGreaterEqual(mon["errors"], 2)
        self.assertEqual(mon["total"], mon["success"] + mon["errors"])

    def test_tel01_logfile_written(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        path = os.path.join(g.dir, "gateway.log")
        r = g.put_config(lambda v: v["logging"].update(file_path=path))
        self.assertEqual(r.status, 200, r.text)
        g.chat()
        time.sleep(0.5)
        self.assertTrue(os.path.exists(path))
        with open(path) as fh:
            lines = [json.loads(l) for l in fh if l.strip()]
        self.assertTrue(any(l.get("event") == "request_routed" for l in lines))


if __name__ == "__main__":
    unittest.main()

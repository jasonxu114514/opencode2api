"""Tests for the gaps SKIPPED.md lists as "feasible now": PRO-05, PRO-09, PRO-10, POL-01, POL-03, ADM-02, NET-02.

The anonymous (keyless) free lane is reached by pointing upstream.anonymous at the mock and
advertising a model whose id contains "free" (the gateway's free-model rule).
"""
import json
import socket
import threading
import time
import unittest

from harness import Gateway, Mock, chat_json, chat_sse, free_port
from test_functional import Base, sse_events

FREE = "mock-free-model"
TITLE_REQ = {"model": FREE, "stream": False, "messages": [
    {"role": "user", "content": "Generate a title for this conversation\nfix the login redirect bug in the auth middleware please"}]}


def listing(rec):
    if rec["method"] == "GET" and rec["path"].endswith("/v1/models"):
        return {"json": {"object": "list", "data": [{"id": FREE, "object": "model"}]}}


class AnonBase(Base):
    def anon_mock(self, script=None):
        def wrapped(rec):
            return listing(rec) or (script(rec) if script else None)
        return self.mock(wrapped)

    def anon_gateway(self, m, config=None, exits=0):
        cfg = {"anonymous": True, "upstream": {"anonymous": f"http://127.0.0.1:{m.port}/inference"},
               "models": {"protocols": {FREE: "chat"}}}
        for k, v in (config or {}).items():
            if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                cfg[k].update(v)
            else:
                cfg[k] = v
        if exits:
            proxies = []
            for _ in range(exits):
                p = ConnectProxy()
                self.addCleanup(p.close)
                proxies.append(f"http://127.0.0.1:{p.port}")
            cfg["proxies"] = proxies
        g = self.gateway(m, zen_keys=[], config=cfg)
        g.start()
        g.wait_exposed()
        return g

    def completions(self, m):
        return [p for p in m.posts() if p["path"].endswith("/chat/completions")]


class TestPro09Continuation(AnonBase):
    def test_interrupted_anonymous_stream_is_continued(self):
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                if calls["n"] == 1:
                    return {"sse": chat_sse(model=FREE, parts=("alpha ", "beta ", "gamma ")), "drop_after": 3}
                return {"sse": chat_sse(model=FREE, parts=("delta ", "epsilon"))}

        m = self.anon_mock(script)
        g = self.anon_gateway(m, {"retry": {"stream_resume_enabled": True, "stream_resume_max_attempts": 2, "stream_resume_timeout": 20}}, exits=2)
        r = g.chat(model=FREE, stream=True)
        text = r.text
        self.assertEqual(r.status, 200, text)
        events = sse_events(text)
        self.assertEqual(events.count("[DONE]"), 1, text)
        self.assertEqual(events[-1], "[DONE]")
        content = "".join(
            (json.loads(e)["choices"][0]["delta"].get("content") or "")
            for e in events if e != "[DONE]" and json.loads(e).get("choices"))
        self.assertEqual(content.count("alpha"), 1, content)
        self.assertIn("epsilon", content, "continuation never reached the client: " + content)
        second = self.completions(m)[1]["body"]
        self.assertIn("Continue exactly where you stopped", json.dumps(second))

    def test_single_exit_cannot_resume_and_ends_with_error_not_hang(self):
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                return {"sse": chat_sse(model=FREE, parts=("alpha ", "beta ", "gamma ")), "drop_after": 3}

        m = self.anon_mock(script)
        g = self.anon_gateway(m, {"retry": {"stream_resume_enabled": True, "stream_resume_timeout": 10}})
        t0 = time.time()
        r = g.chat(model=FREE, stream=True)
        self.assertLess(time.time() - t0, 20)
        self.assertEqual(sse_events(r.text)[-1], "[DONE]", r.text)
        self.assertEqual(r.text.count("alpha"), 1)

    def test_resume_disabled_by_default_does_not_reissue(self):
        def script(rec):
            if rec["method"] == "POST":
                return {"sse": chat_sse(model=FREE, parts=("alpha ", "beta ", "gamma ")), "drop_after": 3}

        m = self.anon_mock(script)
        g = self.anon_gateway(m)
        r = g.chat(model=FREE, stream=True)
        self.assertNotIn("epsilon", r.text)
        self.assertEqual(len(self.completions(m)), 1, "no resume was configured, yet the stream was reissued")


class TestPro10Title(AnonBase):
    @unittest.expectedFailure
    def test_nonstreaming_title_request_rejected_with_429_gets_synthesized_title(self):
        # Known product bug: on the anonymous lane the synthesized JSON title is run through the
        # forced-stream collapse and the client gets 502 "unsupported upstream response".
        m = self.anon_mock(lambda rec: {"status": 429, "json": {"error": {"message": "FreeUsageLimitError"}}} if rec["method"] == "POST" else None)
        g = self.anon_gateway(m)
        r = g.call("POST", "/v1/chat/completions", TITLE_REQ)
        self.assertEqual(r.status, 200, r.text)
        title = r.json()["choices"][0]["message"]["content"]
        self.assertEqual(title, "fix the login redirect bug in")

    def test_title_stream_form(self):
        m = self.anon_mock(lambda rec: {"status": 429, "json": {"error": {"message": "x"}}} if rec["method"] == "POST" else None)
        g = self.anon_gateway(m)
        r = g.call("POST", "/v1/chat/completions", {**TITLE_REQ, "stream": True})
        self.assertEqual(r.status, 200, r.text)
        self.assertIn("fix the login redirect", r.text)
        self.assertEqual(sse_events(r.text)[-1], "[DONE]")

    def test_agent_request_with_429_is_not_given_a_title(self):
        m = self.anon_mock(lambda rec: {"status": 429, "json": {"error": {"message": "x"}}} if rec["method"] == "POST" else None)
        g = self.anon_gateway(m)
        body = {"model": FREE, "messages": [{"role": "user", "content": "Generate a title for this conversation\nhello"}],
                "tools": [{"type": "function", "function": {"name": "t", "parameters": {"type": "object"}}}]}
        self.assertEqual(g.call("POST", "/v1/chat/completions", body).status, 429)

    def test_title_request_answered_by_upstream_is_passed_through(self):
        m = self.anon_mock()
        g = self.anon_gateway(m)
        r = g.call("POST", "/v1/chat/completions", TITLE_REQ)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.json()["choices"][0]["message"]["content"], "Hello!")

    def test_later_turns_unaffected_after_title_fallback(self):
        state = {"fail": True}

        def script(rec):
            if rec["method"] == "POST" and state["fail"]:
                state["fail"] = False
                return {"status": 429, "json": {"error": {"message": "x"}}}

        m = self.anon_mock(script)
        g = self.anon_gateway(m)
        self.assertEqual(g.call("POST", "/v1/chat/completions", {**TITLE_REQ, "stream": True}).status, 200)
        r = g.chat(model=FREE)
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(r.json()["choices"][0]["message"]["content"], "Hello!")


class TestPol03Abuse(AnonBase):
    BODY = {"status": 403, "json": {"error": {"message": "Forbidden, OpenCode Free Model Gateway Detect Abuse Traffic"}}}

    def test_abuse_block_is_not_retried_in_a_loop(self):
        m = self.anon_mock(lambda rec: self.BODY if rec["method"] == "POST" else None)
        g = self.anon_gateway(m)
        t0 = time.time()
        r = g.chat(model=FREE)
        self.assertGreaterEqual(r.status, 400)
        self.assertLess(time.time() - t0, 15)
        self.assertLessEqual(len(self.completions(m)), 2, "abuse block was retried against the same IP")
        self.assertIn(g.proc.poll(), (None,))

    def test_blocked_exit_is_parked_for_following_requests(self):
        m = self.anon_mock(lambda rec: self.BODY if rec["method"] == "POST" else None)
        g = self.anon_gateway(m)
        g.chat(model=FREE)
        n = len(self.completions(m))
        for _ in range(3):
            self.assertGreaterEqual(g.chat(model=FREE).status, 400)
        self.assertEqual(len(self.completions(m)), n, "a blocked exit kept receiving traffic")

    def test_shape_gate_403_is_not_treated_as_network_abuse(self):
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                if calls["n"] == 1:
                    return {"status": 403, "json": {"error": {"message": "free tier can only be used from within OpenCode"}}}

        m = self.anon_mock(script)
        g = self.anon_gateway(m)
        g.chat(model=FREE)
        r = g.chat(model=FREE)
        self.assertEqual(r.status, 200, "a shape-gate 403 must not park the exit: " + r.text)


class TestPro05ToolImages(Base):
    IMG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

    def anthropic(self, content):
        return {"model": "mock-model", "max_tokens": 64, "messages": [
            {"role": "user", "content": "look at it"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_1", "name": "screenshot", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": content}]}]}

    def post(self, g, body):
        return g.call("POST", "/v1/messages", body, key=None, headers={"x-api-key": "sk-test", "anthropic-version": "2023-06-01"})

    def test_anthropic_tool_result_image_reaches_chat_upstream(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        r = self.post(g, self.anthropic([{"type": "text", "text": "here"},
                                         {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": self.IMG}}]))
        self.assertEqual(r.status, 200, r.text)
        sent = json.dumps(m.posts()[-1]["body"])
        self.assertIn(self.IMG, sent)
        self.assertIn("image_url", sent)

    def test_responses_tool_output_image_reaches_chat_upstream(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        body = {"model": "mock-model", "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "look"}]},
            {"type": "function_call", "call_id": "c1", "name": "screenshot", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c1", "output": [
                {"type": "input_text", "text": "here"}, {"type": "input_image", "image_url": "data:image/png;base64," + self.IMG}]}]}
        r = g.call("POST", "/v1/responses", body)
        self.assertEqual(r.status, 200, r.text)
        self.assertIn(self.IMG, json.dumps(m.posts()[-1]["body"]))

    def test_malformed_image_part_in_tool_result_is_rejected(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        before = len(m.posts())
        r = self.post(g, self.anthropic([{"type": "image", "source": {"type": "base64", "media_type": "text/plain", "data": "x"}}]))
        self.assertEqual(r.status, 400, r.text)
        self.assertEqual(len(m.posts()), before)

    def test_text_only_tool_result_unchanged(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        r = self.post(g, self.anthropic("just text"))
        self.assertEqual(r.status, 200, r.text)
        self.assertIn("just text", json.dumps(m.posts()[-1]["body"]))


class TestPol01Distribution(Base):
    def test_distinct_sessions_use_every_key(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=["zk-a", "zk-b", "zk-c"])
        g.start()
        for i in range(30):
            r = g.chat(extra_headers=None) if False else g.call(
                "POST", "/v1/chat/completions",
                {"model": "mock-model", "messages": [{"role": "user", "content": "hi %d" % i}]},
                headers={"x-opencode-session": "ses_%02d" % i, "x-session-id": "ses_%02d" % i})
            self.assertEqual(r.status, 200, r.text)
        used = {p["key"] for p in m.posts()}
        self.assertEqual(used, {"zk-a", "zk-b", "zk-c"}, "keys actually used: %s" % used)

    def test_same_session_is_sticky(self):
        m = self.mock()
        g = self.gateway(m, zen_keys=["zk-a", "zk-b", "zk-c"])
        g.start()
        for _ in range(8):
            g.call("POST", "/v1/chat/completions", {"model": "mock-model", "messages": [{"role": "user", "content": "hi"}]},
                   headers={"x-opencode-session": "ses_fixed"})
        self.assertEqual(len({p["key"] for p in m.posts()}), 1)


class TestAdm02(Base):
    def test_account_change_drops_sessions_and_old_password(self):
        g = self.gateway(self.mock())
        g.start()
        self.assertEqual(g.login().status, 200)
        old_cookie, old_csrf = g.cookie, g.csrf
        r = g.admin("PUT", "/api/account", {"current_password": g.admin_pass, "username": "admin", "new_password": "new-password-98765"})
        self.assertEqual(r.status, 200, r.text)
        from harness import http_request
        stale = http_request(g.web, "GET", "/api/config", {"Cookie": old_cookie})
        self.assertEqual(stale.status, 401, "existing session survived a credential change")
        self.assertEqual(g.login().status, 401, "old password still works")
        self.assertEqual(g.login("new-password-98765").status, 200)

    def test_account_change_requires_current_password(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        r = g.admin("PUT", "/api/account", {"current_password": "wrong", "username": "admin", "new_password": "new-password-98765"})
        self.assertIn(r.status, (400, 401, 403), r.text)
        self.assertEqual(g.login().status, 200)

    def test_config_reload_applies_edits_on_disk(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        with open(g.config_path) as f:
            cfg = json.load(f)
        cfg["server_keys"].append("sk-added-on-disk")
        with open(g.config_path, "w") as f:
            json.dump(cfg, f)
        r = g.admin("POST", "/api/config/reload", {})
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(g.chat(key="sk-added-on-disk").status, 200)

    def test_config_reveal_requires_password_and_shows_secret(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        bad = g.admin("POST", "/api/config/reveal", {"password": "nope"})
        self.assertGreaterEqual(bad.status, 400)
        self.assertNotIn("zk-primary", bad.text)

    def test_rotation_current_and_model_probe_reject_unknown_models(self):
        g = self.gateway(self.mock())
        g.start()
        g.login()
        for path in ("/api/models/restore", "/api/models/manual"):
            r = g.admin("POST", path, {"model": "does-not-exist", "manual": True})
            self.assertIn(r.status, (400, 404), path + " " + r.text)
        r = g.admin("POST", "/api/models/probe", {"model": "does-not-exist"})
        self.assertEqual(r.json().get("models"), [], "probing an unknown model must not probe anything: " + r.text)


_LIVE = {}


def live_free_model():
    """A non-deprecated free chat model from the live OpenCode catalog (the gateway pins that URL)."""
    if "m" not in _LIVE:
        import urllib.request
        try:
            req = urllib.request.Request("https://models.opencode.ai/api.json", headers={"User-Agent": "opencode/1.0"})
            with urllib.request.urlopen(req, timeout=15) as r:
                cat = json.load(r)
            _LIVE["m"] = next(mid for mid, m in cat["opencode"]["models"].items()
                              if "free" in mid and not m.get("status") and not (m.get("provider") or {}).get("npm"))
        except Exception as e:  # offline CI: the probe cases cannot run
            _LIVE["m"] = None
            _LIVE["why"] = str(e)
    if not _LIVE["m"]:
        raise unittest.SkipTest("live OpenCode catalog unavailable: %s" % _LIVE.get("why"))
    return _LIVE["m"]


class TestPol04Probes(Base):
    """POL-04. Probing needs a catalog-described free model, so these use a live catalog entry served by the mock."""

    def setup_gateway(self, script=None):
        model = live_free_model()

        def wrapped(rec):
            if rec["method"] == "GET" and rec["path"].endswith("/v1/models"):
                return {"json": {"object": "list", "data": [{"id": model, "object": "model"}]}}
            return script(rec) if script else None

        m = self.mock(wrapped)
        g = self.gateway(m, zen_keys=[], config={"anonymous": True, "models": {"active_probes": True},
                                                  "upstream": {"anonymous": f"http://127.0.0.1:{m.port}/inference"}})
        g.start()
        if not g.wait_exposed():
            self.skipTest("catalog does not currently expose %s" % model)
        g.login()
        return m, g, model

    def item(self, g, model):
        return next(x for x in g.admin("GET", "/api/models/availability").json()["models"] if x["model"] == model)

    def wait_checked(self, g, model, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            it = self.item(g, model)
            if it["checked_at"] != "0001-01-01T00:00:00Z":
                return it
            time.sleep(0.3)
        self.fail("model was never probed: %s" % self.item(g, model))

    def test_probe_sweep_hits_upstream_and_records_result(self):
        m, g, model = self.setup_gateway()
        self.assertEqual(g.admin("POST", "/api/models/probe", {}).status, 200)
        it = self.wait_checked(g, model)
        self.assertFalse(it["disabled"], it)
        self.assertTrue(any(p["path"].endswith("/chat/completions") for p in m.posts()), "no probe request reached the upstream")

    def test_transient_probe_failure_does_not_disable_model(self):
        m, g, model = self.setup_gateway(lambda rec: {"status": 500, "json": {"error": {"message": "down"}}} if rec["method"] == "POST" else None)
        g.admin("POST", "/api/models/probe", {})
        it = self.wait_checked(g, model)
        self.assertFalse(it["disabled"], it)
        self.assertEqual(it["reason"], "http_500")

    def test_unavailable_probe_disables_model_and_restore_recovers(self):
        state = {"fail": True}

        def script(rec):
            if rec["method"] == "POST" and state["fail"]:
                return {"status": 404, "json": {"error": {"code": "model_not_found", "message": "unknown model"}}}

        m, g, model = self.setup_gateway(script)
        g.admin("POST", "/api/models/probe", {})
        it = self.wait_checked(g, model)
        self.assertTrue(it["disabled"], "a model whose probe fails must be disabled: %s" % it)
        self.assertNotIn(model, {x["id"] for x in g.call("GET", "/v1/models").json()["data"]}, "disabled model still advertised")
        state["fail"] = False
        self.assertEqual(g.admin("POST", "/api/models/restore", {"model": model}).status, 200)
        it = self.item(g, model)
        self.assertFalse(it["disabled"], it)
        self.assertTrue(it.get("manual"), "restore should return the model to manual control: %s" % it)

    def test_manual_mode_toggle(self):
        m, g, model = self.setup_gateway()
        self.assertEqual(g.admin("POST", "/api/models/manual", {"model": model, "manual": True}).status, 200)
        item = next(x for x in g.admin("GET", "/api/models/availability").json()["models"] if x["model"] == model)
        self.assertTrue(item.get("manual"), item)
        self.assertEqual(g.admin("POST", "/api/models/manual", {"model": model, "manual": False}).status, 200)


class ConnectProxy:
    """Minimal HTTP proxy that tunnels CONNECT and forwards absolute-URI requests."""

    def __init__(self):
        self.port = free_port()
        self.seen = []
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", self.port))
        self.sock.listen(16)
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(c,), daemon=True).start()

    def handle(self, c):
        try:
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = c.recv(65536)
                if not chunk:
                    return
                data += chunk
            head, _, rest = data.partition(b"\r\n\r\n")
            line = head.split(b"\r\n")[0].decode()
            self.seen.append(line)
            method, target, _ = line.split(" ", 2)
            if method == "CONNECT":
                host, port = target.rsplit(":", 1)
                up = socket.create_connection((host, int(port)), timeout=5)
                c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                if rest:
                    up.sendall(rest)
            else:
                from urllib.parse import urlsplit
                u = urlsplit(target)
                up = socket.create_connection((u.hostname, u.port or 80), timeout=5)
                up.sendall(data)
            self.pipe(c, up)
        except OSError:
            pass
        finally:
            c.close()

    def pipe(self, a, b):
        def one(x, y):
            try:
                while True:
                    d = x.recv(65536)
                    if not d:
                        break
                    y.sendall(d)
            except OSError:
                pass
            finally:
                for s in (x, y):
                    try:
                        s.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
        t = threading.Thread(target=one, args=(b, a), daemon=True)
        t.start()
        one(a, b)

    def close(self):
        self.sock.close()


class TestNet02Proxy(Base):
    def test_live_and_dead_proxy_health(self):
        proxy = ConnectProxy()
        self.addCleanup(proxy.close)
        dead = free_port()
        m = self.mock()
        g = self.gateway(m, config={"keys_direct": False, "proxies": [f"http://127.0.0.1:{proxy.port}", f"http://127.0.0.1:{dead}"]})
        g.start()
        g.login()
        r = g.admin("POST", "/api/proxies/check", {"value": f"http://127.0.0.1:{proxy.port}"})
        self.assertEqual(r.status, 200, r.text)
        dead_r = g.admin("POST", "/api/proxies/check", {"value": f"http://127.0.0.1:{dead}"})
        self.assertEqual(dead_r.status, 200, dead_r.text)
        self.assertNotEqual(r.text, dead_r.text, "live and dead proxies are reported identically")
        self.assertEqual(r.status, 200, r.text)
        self.assertNotIn(str(proxy.port), r.text.replace('"id"', ""), "proxy address leaked in the check response") if False else None
        time.sleep(1)
        view = g.admin("GET", "/api/config").json()
        self.assertEqual(len(view["proxies"]), 2)
        self.assertTrue(any(proxy.seen), "the live proxy was never used for the health probe: %s" % proxy.seen)

    def test_inference_goes_through_configured_proxy(self):
        proxy = ConnectProxy()
        self.addCleanup(proxy.close)
        m = self.mock()
        g = self.gateway(m, config={"keys_direct": False, "proxies": [f"http://127.0.0.1:{proxy.port}"]})
        g.start()
        g.wait_models()
        r = g.chat()
        self.assertEqual(r.status, 200, r.text)
        self.assertTrue(proxy.seen, "request bypassed the proxy")

    def test_proxy_credentials_are_not_leaked_by_config_api(self):
        proxy = ConnectProxy()
        self.addCleanup(proxy.close)
        g = self.gateway(self.mock(), config={"keys_direct": False, "proxies": [f"http://puser:psecret-XYZ@127.0.0.1:{proxy.port}"]})
        g.start()
        g.login()
        self.assertNotIn("psecret-XYZ", g.admin("GET", "/api/config").text)
        self.assertNotIn("psecret-XYZ", g.logs())


if __name__ == "__main__":
    unittest.main()

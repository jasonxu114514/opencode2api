"""Feature/regression tests for features proposed in upstream pull requests.

Each test names the PR it exercises. They are expected to FAIL on a tree that lacks the
feature and pass with it, so run them against a build with the PR merged.
"""
import json
import os
import subprocess
import tempfile
import time
import unittest

from harness import BIN, Gateway, Mock, chat_json, chat_sse, free_port, http_request
from test_functional import Base, sse_events

ERR500 = {"status": 500, "json": {"error": {"message": "boom"}}}


def model_ids(g):
    return {m["id"] for m in g.call("GET", "/v1/models").json()["data"]}


class TestHiddenModels(Base):
    """PR #119: models.hidden."""

    def test_hidden_model_not_listed_nor_routed_nor_called(self):
        m = self.mock()
        g = self.gateway(m, config={"models": {"hidden": ["other-model"]}})
        g.start()
        g.wait_models()
        ids = model_ids(g)
        self.assertIn("mock-model", ids)
        self.assertNotIn("other-model", ids)
        before = len(m.posts())
        r = g.chat(model="other-model")
        self.assertGreaterEqual(r.status, 400, r.text)
        self.assertLess(r.status, 500, r.text)
        self.assertEqual(len(m.posts()), before, "hidden model must not reach upstream")
        self.assertEqual(g.chat().status, 200)

    def test_hide_via_admin_api_takes_effect_and_persists(self):
        g = self.gateway(self.mock())
        g.start()
        g.wait_models()
        self.assertEqual(g.login().status, 200)
        self.assertEqual(g.admin("POST", "/api/models/hide", {"model": "other-model"}).status, 400, "hidden flag required")
        r = g.admin("POST", "/api/models/hide", {"model": "other-model", "hidden": True})
        self.assertEqual(r.status, 200, r.text)
        self.assertNotIn("other-model", model_ids(g))
        g.restart()
        g.wait_models()
        self.assertNotIn("other-model", model_ids(g))
        self.assertEqual(g.login().status, 200)
        self.assertEqual(g.admin("POST", "/api/models/hide", {"model": "other-model", "hidden": False}).status, 200)
        self.assertIn("other-model", model_ids(g))

    def test_put_config_without_hidden_keeps_blacklist(self):
        g = self.gateway(self.mock(), config={"models": {"hidden": ["other-model"]}})
        g.start()
        g.wait_models()
        self.assertEqual(g.login().status, 200)

        def mutate(view):
            view.get("models", {}).pop("hidden", None)

        r = g.put_config(mutate)
        self.assertEqual(r.status, 200, r.text)
        self.assertNotIn("other-model", model_ids(g))


class TestModelFallback(Base):
    """PR #115: model_fallback."""

    def test_retryable_failure_falls_back_to_other_model(self):
        def script(rec):
            if rec["method"] == "POST" and rec["body"].get("model") == "mock-model":
                return ERR500

        m = self.mock(script)
        g = self.gateway(m, config={"model_fallback": {"mock-model": "other-model"}})
        g.start()
        g.wait_models()
        r = g.chat()
        self.assertEqual(r.status, 200, r.text)
        self.assertEqual(m.posts()[-1]["body"]["model"], "other-model")

    def test_non_retryable_4xx_does_not_fall_back(self):
        def script(rec):
            if rec["method"] == "POST" and rec["body"].get("model") == "mock-model":
                return {"status": 400, "json": {"error": {"message": "bad request"}}}

        m = self.mock(script)
        g = self.gateway(m, config={"model_fallback": {"mock-model": "other-model"}})
        g.start()
        g.wait_models()
        r = g.chat()
        self.assertEqual(r.status, 400, r.text)
        self.assertNotIn("other-model", [p["body"].get("model") for p in m.posts()])

    def test_fallback_is_single_hop(self):
        m = self.mock(lambda rec: ERR500 if rec["method"] == "POST" else None)
        g = self.gateway(m, config={"model_fallback": {"mock-model": "other-model"}})
        g.start()
        g.wait_models()
        t0 = time.time()
        r = g.chat()
        self.assertGreaterEqual(r.status, 500)
        self.assertLess(time.time() - t0, 25)
        self.assertEqual({p["body"]["model"] for p in m.posts()}, {"mock-model", "other-model"})

    def test_fallback_cycle_is_rejected_or_bounded(self):
        m = self.mock(lambda rec: ERR500 if rec["method"] == "POST" else None)
        g = self.gateway(m, config={"model_fallback": {"mock-model": "other-model", "other-model": "mock-model"}})
        try:
            g.start()
        except RuntimeError as e:
            self.assertIn("cycle", str(e))
            return
        g.wait_models()
        t0 = time.time()
        self.assertGreaterEqual(g.chat().status, 500)
        self.assertLess(time.time() - t0, 25, "fallback must not ping-pong")

    def test_no_fallback_configured_fails_plainly(self):
        m = self.mock(lambda rec: ERR500 if rec["method"] == "POST" else None)
        g = self.gateway(m)
        g.start()
        self.assertGreaterEqual(g.chat().status, 500)
        self.assertEqual({p["body"]["model"] for p in m.posts()}, {"mock-model"})


class TestStreamBudget(Base):
    """PR #137: retry.stream_timeout_seconds."""

    def slow_stream(self, rec):
        if rec["method"] == "POST":
            return {"sse": chat_sse(parts=("a", "b", "c", "d")), "frame_delay": 1.0}

    def test_stream_outlives_request_budget(self):
        g = self.gateway(self.mock(self.slow_stream), config={"retry": {"timeout_seconds": 2, "stream_timeout_seconds": 30}})
        g.start()
        r = g.chat(stream=True)
        text = r.text
        self.assertEqual(sse_events(text)[-1], "[DONE]", text)
        for part in "abcd":
            self.assertIn('"%s"' % part, text)

    def test_stream_budget_still_bounds_stream(self):
        def script(rec):
            if rec["method"] == "POST":
                return {"sse": chat_sse(parts=("a",) * 12), "frame_delay": 1.0}

        g = self.gateway(self.mock(script), config={"retry": {"timeout_seconds": 20, "stream_timeout_seconds": 3}})
        g.start()
        t0 = time.time()
        r = g.chat(stream=True)
        self.assertLess(time.time() - t0, 10, "stream budget must cut the stream")
        self.assertNotEqual(sse_events(r.text)[-1:], ["[DONE]"] if r.text.count('"a"') >= 12 else [])

    def test_default_keeps_request_budget_over_stream(self):
        g = self.gateway(self.mock(self.slow_stream), config={"retry": {"timeout_seconds": 2}})
        g.start()
        t0 = time.time()
        g.chat(stream=True)
        self.assertLess(time.time() - t0, 4.5)


class TestUnionCatalog(Base):
    """PR #138: tier model list is the union across keys."""

    def test_models_listed_by_any_key_are_served(self):
        def script(rec):
            if rec["method"] == "GET" and rec["path"].endswith("/v1/models"):
                ids = ["mock-model"] if rec["key"] == "zk-small" else ["mock-model", "other-model"]
                return {"json": {"object": "list", "data": [{"id": i, "object": "model"} for i in ids]}}

        for keys in (["zk-small", "zk-big"], ["zk-big", "zk-small"]):
            with self.subTest(keys=keys):
                m = self.mock(script)
                g = self.gateway(m, zen_keys=keys)
                g.start()
                g.wait_models()
                time.sleep(1)
                self.assertEqual(model_ids(g), {"mock-model", "other-model"})

    def test_failing_key_does_not_abort_listing(self):
        def script(rec):
            if rec["method"] == "GET" and rec["path"].endswith("/v1/models") and rec["key"] == "zk-bad":
                return {"status": 401, "json": {"error": {"message": "nope"}}}

        g = self.gateway(self.mock(script), zen_keys=["zk-bad", "zk-good"])
        g.start()
        g.wait_models()
        self.assertIn("mock-model", model_ids(g))


class TestGatewayHardening(Base):
    """PR #118."""

    def run_bin(self, cfg, wait=10):
        d = tempfile.mkdtemp(prefix="o2a-")
        self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True))
        p = os.path.join(d, "config.json")
        with open(p, "w") as f:
            json.dump(cfg, f)
        proc = subprocess.Popen([BIN, "-config", p], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=d)
        try:
            out, _ = proc.communicate(timeout=wait)
            return proc.returncode, out.decode("utf-8", "replace")
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            return None, ""

    def base_cfg(self, **kw):
        cfg = {"listen": "127.0.0.1:%d" % free_port(), "server_keys": ["sk-test"], "zen_keys": ["zk"]}
        cfg.update(kw)
        return cfg

    def test_bad_listen_address_exits_nonzero(self):
        code, out = self.run_bin(self.base_cfg(listen="not a valid::address"))
        self.assertIsNotNone(code, "gateway kept running with an invalid listen address")
        self.assertEqual(code, 1, out)

    def test_bad_webui_address_exits_nonzero_only_when_enabled(self):
        code, out = self.run_bin(self.base_cfg(webui={"enabled": True, "listen": "bogus::addr", "username": "a", "password": "admin-pass-12345"}))
        self.assertEqual(code, 1, out)
        code, _ = self.run_bin(self.base_cfg(webui={"enabled": False, "listen": "bogus::addr"}), wait=4)
        self.assertIsNone(code, "a disabled webui block must not block start-up")

    def test_not_ready_without_any_upstream_key(self):
        g = self.gateway(self.mock())
        g.start()
        g.wait_models()
        self.assertEqual(g.login().status, 200)

        def mutate(view):
            view["zen_keys"] = []
            view["go_keys"] = []

        r = g.put_config(mutate)
        if r.status != 200:
            self.skipTest("config validation refuses removing all upstream keys: " + r.text)
        h = g.call("GET", "/healthz", key=None)
        self.assertEqual(h.status, 503, h.text)
        self.assertFalse(h.json().get("ready", False), h.text)

    def test_huge_prelude_before_first_event_is_not_a_failure(self):
        banner = [": " + "x" * 1000 + "\n\n"] * 1200  # > 1 MiB of comment frames
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                return {"sse": banner + chat_sse(parts=("ok",))}

        m = self.mock(script)
        g = self.gateway(m)
        g.start()
        r = g.chat(stream=True)
        self.assertEqual(r.status, 200)
        self.assertEqual(sse_events(r.text)[-1], "[DONE]")
        self.assertIn('"ok"', r.text)
        self.assertEqual(calls["n"], 1, "oversized prelude must not trigger a retry")


class TestErrorBodyBound(Base):
    """PR #186: a stalled upstream error body must not eat the whole retry budget."""

    def test_stalled_error_body_fails_over_quickly(self):
        calls = {"n": 0}

        def script(rec):
            if rec["method"] == "POST":
                calls["n"] += 1
                if calls["n"] == 1:
                    return {"status": 429, "stall_body": 30}

        g = self.gateway(self.mock(script), zen_keys=["zk-a", "zk-b"], config={"retry": {"max_attempts": 3, "timeout_seconds": 60}})
        g.start()
        t0 = time.time()
        r = g.chat()
        took = time.time() - t0
        self.assertEqual(r.status, 200, r.text)
        self.assertLess(took, 10, "stalled error body held the retry loop for %.1fs" % took)

    def test_error_body_still_forwarded_to_client(self):
        m = self.mock(lambda rec: {"status": 400, "json": {"error": {"message": "specific-reason-xyz"}}} if rec["method"] == "POST" else None)
        g = self.gateway(m)
        g.start()
        r = g.chat()
        self.assertEqual(r.status, 400)
        self.assertIn("specific-reason-xyz", r.text)


class TestResponsesBridge(Base):
    """PR #191 (custom_tool_call history) and PR #117 (n>1, dangling previous_response_id)."""

    def test_custom_tool_call_history_is_accepted(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        body = {"model": "mock-model", "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "patch it"}]},
            {"type": "custom_tool_call", "call_id": "call_1", "name": "apply_patch", "input": "*** Begin Patch\n*** End Patch"},
            {"type": "custom_tool_call_output", "call_id": "call_1", "output": "Done!"},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "thanks"}]},
        ]}
        r = g.call("POST", "/v1/responses", body)
        self.assertEqual(r.status, 200, r.text)
        sent = json.dumps(m.posts()[-1]["body"])
        self.assertIn("apply_patch", sent)
        self.assertIn("Begin Patch", sent)
        self.assertIn("Done!", sent)

    def test_unknown_input_item_type_still_rejected(self):
        g = self.gateway(self.mock())
        g.start()
        r = g.call("POST", "/v1/responses", {"model": "mock-model", "input": [{"type": "totally_unknown_item"}]})
        self.assertEqual(r.status, 400, r.text)

    def test_chat_n_greater_than_one_is_rejected(self):
        m = self.mock()
        g = self.gateway(m)
        g.start()
        before = len(m.posts())
        r = g.chat(n=3)
        self.assertEqual(r.status, 400, r.text)
        self.assertEqual(len(m.posts()), before)
        self.assertEqual(g.chat(n=1).status, 200)


class TestClientIPLimits(Base):
    """PR #187: -trust-cloudflare-client-ip."""

    def fail_logins(self, g, n, headers):
        return [http_request(g.web, "POST", "/api/auth/login", headers, {"username": "admin", "password": "wrong-%d" % i}).status for i in range(n)]

    def test_flag_off_header_is_ignored(self):
        g = self.gateway(self.mock())
        g.start()
        for i in range(12):
            self.fail_logins(g, 1, {"CF-Connecting-IP": "203.0.113.%d" % i})
        r = http_request(g.web, "POST", "/api/auth/login", {"CF-Connecting-IP": "198.51.100.9"}, {"username": "admin", "password": g.admin_pass})
        self.assertEqual(r.status, 429, "header must not be trusted by default")

    def test_flag_on_limits_per_cloudflare_client(self):
        g = self.gateway(self.mock(), args=["-trust-cloudflare-client-ip"])
        g.start()
        self.assertIn(429, self.fail_logins(g, 10, {"CF-Connecting-IP": "203.0.113.1"}))
        r = http_request(g.web, "POST", "/api/auth/login", {"CF-Connecting-IP": "198.51.100.9"}, {"username": "admin", "password": g.admin_pass})
        self.assertEqual(r.status, 200, "another client must not be locked out: " + r.text)
        r = http_request(g.web, "POST", "/api/auth/login", {"CF-Connecting-IP": "203.0.113.1"}, {"username": "admin", "password": g.admin_pass})
        self.assertEqual(r.status, 429, "the abusive client stays limited")

    def test_flag_on_malformed_header_falls_back_to_shared_bucket(self):
        g = self.gateway(self.mock(), args=["-trust-cloudflare-client-ip"])
        g.start()
        for h in ("garbage", "1.2.3.4, 5.6.7.8"):
            self.fail_logins(g, 3, {"CF-Connecting-IP": h})
        self.assertIn(429, self.fail_logins(g, 6, {}), "bad values share the peer bucket")


if __name__ == "__main__":
    unittest.main()

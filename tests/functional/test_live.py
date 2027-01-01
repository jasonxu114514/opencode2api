"""Tier 3: the compiled gateway against the real OpenCode Zen/Go upstream with a real key.

    OPENCODE_LIVE_KEY=<zen/go key> tests/functional/run.sh test_live

Skipped when the variable is unset. The key is only passed to the gateway through its config file
in a temp dir (removed afterwards) and is never printed. Prompts are tiny and use free models.
"""
import json
import os
import time
import unittest

from harness import Gateway, http_request
from test_functional import Base, sse_events

KEY = os.environ.get("OPENCODE_LIVE_KEY")


def text_of(resp_json):
    return resp_json["choices"][0]["message"].get("content") or ""


@unittest.skipUnless(KEY, "set OPENCODE_LIVE_KEY to run live upstream tests")
class TestLive(Base):
    model = None

    def live(self, **kw):
        cfg = {"upstream": {}, "models": {}, "retry": {"max_attempts": 3, "timeout_seconds": 90}}
        for k, v in kw.pop("config", {}).items():
            if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                cfg[k].update(v)
            else:
                cfg[k] = v
        # No mock: the gateway's default upstreams (https://opencode.ai/zen, /zen/go) are used.
        g = self.gateway(None, zen_keys=kw.pop("zen_keys", [KEY]), config=cfg, **kw)
        g.start()
        g.wait_models(timeout=60)
        return g

    def pick_model(self, g, tier_free=True):
        ids = [m["id"] for m in g.call("GET", "/v1/models").json()["data"]]
        free = [i for i in ids if "free" in i or i == "big-pickle"]
        if not free:
            self.skipTest("no free model advertised: %s" % ids[:10])
        return free[0]

    def quota_skip(self, r):
        if r.status == 429 and "Free usage limit reached" in r.text:
            self.skipTest("free usage quota of this key is exhausted")

    def chat(self, g, model, **extra):
        body = {"model": model, "max_tokens": 64, "messages": [{"role": "user", "content": "Reply with the single word: pong"}]}
        stream = extra.pop("stream", False)
        if stream:
            body["stream"] = True
        body.update(extra)
        r = g.call("POST", "/v1/chat/completions", body, timeout=120)
        if r.status == 429 and "Free usage limit reached" in r.text and not getattr(self, "expect_error", False):
            self.skipTest("free usage quota of this key is exhausted")
        return r

    def test_live01_models_and_health(self):
        g = self.live()
        h = g.health()
        self.assertTrue(h["ready"], h)
        self.assertEqual(h["keys"]["zen"], 1)
        ids = {m["id"] for m in g.call("GET", "/v1/models").json()["data"]}
        self.assertGreater(len(ids), 3, ids)

    def test_live02_nonstreaming_chat(self):
        g = self.live()
        model = self.pick_model(g)
        r = self.chat(g, model)
        self.assertEqual(r.status, 200, r.text[:400])
        out = r.json()
        self.assertEqual(out["object"], "chat.completion")
        self.assertTrue(out["choices"][0]["finish_reason"])
        self.assertIn("usage", out)

    def test_live03_streaming_chat(self):
        g = self.live()
        model = self.pick_model(g)
        r = self.chat(g, model, stream=True)
        self.assertEqual(r.status, 200, r.text[:400])
        self.assertIn("text/event-stream", r.headers["content-type"])
        events = sse_events(r.text)
        self.assertEqual(events[-1], "[DONE]")
        self.assertEqual(events.count("[DONE]"), 1)
        chunks = [json.loads(e) for e in events[:-1]]
        self.assertTrue(all("choices" in c or "error" in c for c in chunks))
        self.assertFalse(any("error" in c for c in chunks), r.text[:400])

    def test_live04_anthropic_and_responses_bridges(self):
        g = self.live()
        model = self.pick_model(g)
        a = g.call("POST", "/v1/messages", {"model": model, "max_tokens": 64, "messages": [{"role": "user", "content": "Say pong"}]},
                   key=None, headers={"x-api-key": "sk-test", "anthropic-version": "2023-06-01"}, timeout=120)
        self.quota_skip(a)
        self.assertEqual(a.status, 200, a.text[:400])
        self.assertEqual(a.json()["type"], "message")
        self.assertTrue(a.json()["content"])
        r = g.call("POST", "/v1/responses", {"model": model, "max_output_tokens": 64, "input": "Say pong"}, timeout=120)
        self.quota_skip(r)
        self.assertEqual(r.status, 200, r.text[:400])
        self.assertEqual(r.json()["object"], "response")

    def test_live05_tool_call_roundtrip(self):
        g = self.live()
        model = self.pick_model(g)
        tools = [{"type": "function", "function": {"name": "get_weather", "description": "Get the weather for a city",
                                                  "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]
        r = self.chat(g, model, max_tokens=256, tools=tools, tool_choice="auto",
                      messages=[{"role": "user", "content": "What is the weather in Paris? Use the get_weather tool."}])
        self.assertEqual(r.status, 200, r.text[:400])
        msg = r.json()["choices"][0]["message"]
        if not msg.get("tool_calls"):
            self.skipTest("model chose not to call the tool: %r" % (msg.get("content") or "")[:80])
        call = msg["tool_calls"][0]
        self.assertEqual(call["function"]["name"], "get_weather")
        self.assertIn("city", json.loads(call["function"]["arguments"]))
        follow = self.chat(g, model, max_tokens=128, tools=tools, messages=[
            {"role": "user", "content": "What is the weather in Paris? Use the get_weather tool."}, msg,
            {"role": "tool", "tool_call_id": call["id"], "content": "Sunny, 21C"}])
        self.assertEqual(follow.status, 200, follow.text[:400])

    def test_live06_pool_fails_over_from_bad_key(self):
        g = self.live(zen_keys=["sk-definitely-invalid-key", KEY])
        model = self.pick_model(g)
        good = self.live()
        self.chat(good, model)  # skips the test when the good key has no quota left
        for _ in range(3):
            r = self.chat(g, model)
            self.assertEqual(r.status, 200, r.text[:300])

    def test_live07_only_bad_key_gives_clean_error_without_leaking(self):
        g = self.live(zen_keys=["sk-definitely-invalid-key-LEAKCHECK"])
        self.expect_error = True
        r = self.chat(g, "big-pickle")
        self.assertGreaterEqual(r.status, 400)
        self.assertNotIn("LEAKCHECK", r.text)
        self.assertNotIn("LEAKCHECK", g.logs())
        self.assertIn("error", r.json())

    def test_live08_secrets_never_leak_with_real_key(self):
        g = self.live()
        model = self.pick_model(g)
        self.assertEqual(self.chat(g, model).status, 200)
        g.login()
        self.assertNotIn(KEY, g.admin("GET", "/api/config").text)
        self.assertNotIn(KEY, g.logs())
        self.assertNotIn(KEY, self.chat(g, model).text)

    def test_live09_telemetry_records_real_request(self):
        g = self.live()
        model = self.pick_model(g)
        self.assertEqual(self.chat(g, model).status, 200)
        g.login()
        mon = g.admin("GET", "/api/monitor")
        self.assertEqual(mon.status, 200, mon.text[:200])
        self.assertIn(model, mon.text)

    def test_live10_unknown_model_is_rejected_locally(self):
        g = self.live()
        r = self.chat(g, "no-such-model-xyz")
        self.assertIn(r.status, (400, 404, 410), r.text[:300])

    def test_live11_go_tier_key(self):
        g = self.gateway(None, zen_keys=[], config={"go_keys": [KEY], "prefer": "go", "upstream": {}, "retry": {"max_attempts": 3, "timeout_seconds": 90}})
        g.start()
        g.wait_models(timeout=60)
        ids = [m["id"] for m in g.call("GET", "/v1/models").json()["data"]]
        if not ids:
            self.skipTest("Go tier advertises nothing for this key")
        r = self.chat(g, ids[0])
        self.assertIn(r.status, (200, 402, 403, 429), r.text[:300])
        if r.status == 403:
            self.assertIn("Go", r.json()["error"]["message"], "the upstream reason must reach the client")
        self.assertNotIn(KEY, r.text)

    def test_live12_anonymous_free_lane(self):
        """Keyless lane against the real free tier; skipped if this egress IP is blocked or rate limited."""
        g = self.gateway(None, zen_keys=[], config={"anonymous": True, "upstream": {}, "retry": {"max_attempts": 3, "timeout_seconds": 90}})
        g.start()
        if not g.wait_exposed(timeout=60):
            self.skipTest("anonymous lane exposes no model")
        model = next((m["id"] for m in g.call("GET", "/v1/models").json()["data"] if "free" in m["id"]), None)
        if not model:
            self.skipTest("no free model advertised")
        r = self.chat(g, model)
        if r.status in (403, 429, 502, 503):
            self.skipTest("anonymous lane unavailable from this IP: %s %s" % (r.status, r.text[:120]))
        self.assertEqual(r.status, 200, r.text[:300])
        s = self.chat(g, model, stream=True)
        if s.status == 200:
            self.assertEqual(sse_events(s.text)[-1], "[DONE]")


if __name__ == "__main__":
    unittest.main()

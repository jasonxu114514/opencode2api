import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_IP_ECHO_URL,
  DEFAULT_IP_ECHO_URLS,
  DEFAULT_PROBE_TARGETS,
  createSystem,
  normalizeIpEchoUrls,
  normalizeProbeTargets,
} from "./system.mjs";

test("createSystem uses rotating IP echo URLs and generic probe targets by default", () => {
  assert.equal(DEFAULT_IP_ECHO_URL, "https://checkip.amazonaws.com");
  assert.deepEqual(DEFAULT_IP_ECHO_URLS, [
    "https://checkip.amazonaws.com",
    "https://ipinfo.io/ip",
    "https://api.ipify.org",
  ]);
  assert.deepEqual(DEFAULT_PROBE_TARGETS, [
    "https://www.gstatic.com/generate_204",
    "https://checkip.amazonaws.com",
  ]);
  const sys = createSystem({ sudo: false });
  assert.deepEqual(sys.ipEchoUrls, [...DEFAULT_IP_ECHO_URLS]);
  assert.deepEqual(sys.probeTargets, [...DEFAULT_PROBE_TARGETS]);
});

test("normalizeIpEchoUrls validates custom URLs and rejects invalid values", () => {
  assert.deepEqual(normalizeIpEchoUrls([" https://ipinfo.io/ip "]), ["https://ipinfo.io/ip"]);
  assert.deepEqual(normalizeIpEchoUrls(undefined, "https://api.ipify.org"), ["https://api.ipify.org"]);
  assert.throws(() => normalizeIpEchoUrls([]), /non-empty array/);
  assert.throws(() => normalizeIpEchoUrls(["ftp://example.com"]), /http\(s\)/);
  assert.throws(() => normalizeIpEchoUrls(undefined, "bad"), /http\(s\)/);
});

test("normalizeProbeTargets accepts empty and custom http(s) lists and rejects invalid entries", () => {
  assert.deepEqual(normalizeProbeTargets([]), []);
  assert.deepEqual(normalizeProbeTargets([" https://example.com/health "]), [
    "https://example.com/health",
  ]);
  assert.throws(() => normalizeProbeTargets("https://example.com"), /array/);
  assert.throws(() => normalizeProbeTargets(["ftp://example.com"]), /http\(s\)/);
  assert.throws(() => createSystem({ sudo: false, probeTargets: ["not-a-url"] }), /http\(s\)/);
});

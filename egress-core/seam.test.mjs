import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CORE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SELF_FILE = path.resolve(fileURLToPath(import.meta.url));

const FORBIDDEN = new RegExp(
  [
    "opencode",
    "deepseek",
    "anthropic",
    "gemini",
    "claude",
    "openai",
    "chat/completions",
    "x-native-proxy",
    "quota",
    "broker",
    "credential",
    "session",
    "proxyfile",
    "proxy-file",
    "ofm-outlet",
    "18795",
    "\\bmodel\\b",
  ].join("|"),
  "i"
);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test("egress-core contains zero provider, OpenAI, or downstream consumer leaks", () => {
  const violations = [];
  for (const file of walk(CORE_ROOT)) {
    if (path.resolve(file) === SELF_FILE) continue;
    const rel = path.relative(CORE_ROOT, file);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const match = FORBIDDEN.exec(line);
      if (match) {
        violations.push(`${rel}:${index + 1}: matched "${match[0]}"`);
      }
      if (/\/v1\//.test(line) && !/\/api\/v1\/client\/subscribe/.test(line)) {
        violations.push(`${rel}:${index + 1}: matched "/v1/"`);
      }
      if (/providers\/opencode/.test(line)) {
        violations.push(`${rel}:${index + 1}: imports downstream layer`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

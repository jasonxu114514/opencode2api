// Checks the WebUI translation dictionaries: every locale is a subset of English,
// and every key referenced from index.html or a page module exists in English.
const fs = require("fs");
const path = require("path");
const web = process.argv[2];
const js = path.join(web, "js");
const src = fs.readFileSync(path.join(js, "i18n.js"), "utf8");
const start = src.indexOf("const DICTIONARY =");
const end = src.indexOf("\nlet locale");
const dict = new Function(src.slice(start, end).replace("const DICTIONARY =", "return "))();
const problems = [];
for (const code of ["en", "vi", "it"]) if (!dict[code]) problems.push(`locale ${code} is not defined`);
const en = new Set(Object.keys(dict.en || {}));
for (const [code, entries] of Object.entries(dict)) {
  const extra = Object.keys(entries).filter((k) => !en.has(k));
  if (extra.length) problems.push(`${code} has keys unknown to en: ${extra.slice(0, 5).join(", ")}`);
}
const files = [...fs.readdirSync(js).filter((f) => f.endsWith(".js")).map((f) => path.join(js, f)),
  ...fs.readdirSync(path.join(js, "pages")).map((f) => path.join(js, "pages", f))];
const str = "(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|`(?:[^`\\\\]|\\\\.)*`)";
const used = new Set();
for (const f of files) {
  for (const m of fs.readFileSync(f, "utf8").matchAll(new RegExp(`\\bt\\(\\s*${str}\\s*,\\s*["'\`]([\\w.\\-]+)["'\`]`, "g"))) used.add(m[1]);
}
const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
for (const m of html.matchAll(/data-i18n(?:-[a-z]+)?="([\w.\-]+)"/g)) used.add(m[1]);
const missing = [...used].filter((k) => !en.has(k));
if (missing.length) problems.push(`keys used but missing from en: ${missing.slice(0, 10).join(", ")}`);
if (used.size < 100) problems.push(`suspiciously few translation keys found (${used.size})`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${used.size} keys referenced, ${en.size} in en`);

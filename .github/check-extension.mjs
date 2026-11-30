// Checks a browser extension would load: manifest.json is valid MV3, every file it
// names exists (icons, background service worker, popup), and every script and
// stylesheet the popup page loads exists. Usage: node .github/check-extension.mjs <extension folder>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] || ".";
const problems = [];
const need = (rel, why) => {
  if (!rel) return;
  if (!existsSync(join(dir, rel))) problems.push(`${why}: ${rel} is missing`);
};

const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
if (manifest.manifest_version !== 3) problems.push(`manifest_version is ${manifest.manifest_version}, expected 3`);
for (const key of ["name", "version"]) if (!manifest[key]) problems.push(`manifest has no ${key}`);
if (manifest.version && !/^\d+(\.\d+){0,3}$/.test(manifest.version)) problems.push(`version "${manifest.version}" isn't 1-4 dot-separated numbers`);

for (const [size, path] of Object.entries(manifest.icons || {})) need(path, `icon ${size}`);
need(manifest.background?.service_worker, "background service worker");
const action = manifest.action || {};
const actionIcons = typeof action.default_icon === "string" ? { any: action.default_icon } : action.default_icon || {};
for (const [size, path] of Object.entries(actionIcons)) need(path, `action icon ${size}`);
need(action.default_popup, "popup");

if (action.default_popup && existsSync(join(dir, action.default_popup))) {
  const html = readFileSync(join(dir, action.default_popup), "utf8");
  for (const m of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) if (!/^https?:/.test(m[1])) need(m[1], "popup script");
  for (const m of html.matchAll(/<link[^>]*\shref="([^"]+\.css)"/g)) if (!/^https?:/.test(m[1])) need(m[1], "popup stylesheet");
  if (/<script(?![^>]*\ssrc=)[^>]*>\s*\S/.test(html)) problems.push("popup has an inline <script>, which MV3's content security policy blocks");
}

if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(`${manifest.name} ${manifest.version}: manifest and the files it names are fine`);

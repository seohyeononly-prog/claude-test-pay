// Assembles the deployable Edge Function bundle into supabase/functions/app/.generated/
// (gitignored) by:
//   1. Substituting TOSS_CLIENT_KEY / TOSS_SECRET_KEY placeholders from the workspace .env
//      into the committed index.template.ts (which itself contains no secrets).
//   2. Copying the Vite production build (dist/) into .generated/static/.
//
// Run after `vite build`. See package.json "build" script.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function parseEnv(content) {
  const out = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const envPath = join(root, ".env");
if (!existsSync(envPath)) {
  console.error(".env not found at workspace root. TOSS_CLIENT_KEY / TOSS_SECRET_KEY are required.");
  process.exit(1);
}
const env = parseEnv(readFileSync(envPath, "utf-8"));

const clientKey = env.TOSS_CLIENT_KEY ?? "";
const secretKey = env.TOSS_SECRET_KEY ?? "";

if (!clientKey.startsWith("test_gck_")) {
  console.warn("WARNING: TOSS_CLIENT_KEY does not start with test_gck_ — payments will be disabled at runtime.");
}
if (!secretKey.startsWith("test_gsk_")) {
  console.warn("WARNING: TOSS_SECRET_KEY does not start with test_gsk_ — payment confirmation will be disabled at runtime.");
}

const distDir = join(root, "dist");
if (!existsSync(distDir)) {
  console.error("dist/ not found. Run `vite build` first.");
  process.exit(1);
}

const indexHtml = readFileSync(join(distDir, "index.html"), "utf-8");
const indexCss = readFileSync(join(distDir, "assets", "index.css"), "utf-8");
const indexJs = readFileSync(join(distDir, "assets", "index.js"), "utf-8");

const templatePath = join(root, "supabase", "functions", "app", "index.template.ts");
const template = readFileSync(templatePath, "utf-8");
const rendered = template
  .replaceAll("__TOSS_CLIENT_KEY__", clientKey)
  .replaceAll("__TOSS_SECRET_KEY__", secretKey)
  .replace("__INDEX_HTML__", JSON.stringify(indexHtml))
  .replace("__INDEX_CSS__", JSON.stringify(indexCss))
  .replace("__INDEX_JS__", JSON.stringify(indexJs));

const generatedDir = join(root, "supabase", "functions", "app", ".generated");
if (existsSync(generatedDir)) rmSync(generatedDir, { recursive: true, force: true });
mkdirSync(generatedDir, { recursive: true });

writeFileSync(join(generatedDir, "index.ts"), rendered, "utf-8");

console.log("Edge Function bundle prepared at supabase/functions/app/.generated/index.ts");

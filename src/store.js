// Tiny JSON-on-disk store: plain files in data/ are all the database this
// app needs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// On Cloudflare there's no project folder (and no data/): everything is in D1
// and R2 there, so ROOT is only meaningful under Node.
export const ROOT = (() => {
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  } catch {
    return '/';
  }
})();
// data/ next to the code, or DATA_DIR if set (read on every call, so tests
// and the MCP server can point it elsewhere).
export const dataDir = () => (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data'));

export function dataPath(...parts) {
  return path.join(dataDir(), ...parts);
}

export function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// Minimal .env loader so the app has zero dependencies.
// - "export KEY=value" and quoted values are fine.
// - If a key appears more than once, the last line with a value wins, so an
//   empty placeholder (KEY=) followed by the real line works.
// - Variables already set in the real environment are left alone.
export function loadEnv(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return {};
  const found = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (value || !(m[1] in found)) found[m[1]] = value;
  }
  for (const [key, value] of Object.entries(found)) {
    if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
  }
  return found;
}

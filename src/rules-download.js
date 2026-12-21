// Download the Magic Comprehensive Rules (plain text) into data/rules.txt.
// With no URL, finds the newest .txt link on Wizards' rules page.
import fs from 'node:fs';
import { dataPath } from './store.js';

const RULES_PAGE = 'https://magic.wizards.com/en/rules';

export async function latestRulesUrl() {
  const res = await fetch(RULES_PAGE, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Couldn't open ${RULES_PAGE} (${res.status}).`);
  const html = await res.text();
  const links = [...html.matchAll(/https?:\/\/media\.wizards\.com\/[^"'<>]*?MagicCompRules[^"'<>]*?\.txt/gi)].map((m) => m[0]);
  if (!links.length) throw new Error(`No .txt link on ${RULES_PAGE}. Copy it from the page and run: npm run fetch-rules -- "<link>"`);
  const date = (u) => Number(decodeURIComponent(u).match(/(\d{8})\D*\.txt$/i)?.[1] || 0); // "%20" next to the date would confuse it
  return links.sort((a, b) => date(b) - date(a))[0];
}

export async function fetchRulesText(url) {
  url ||= await latestRulesUrl();
  const res = await fetch(url.replace(/ /g, '%20'), { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  // Usually UTF-8; older files were Windows-1252.
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
  return { url, text };
}

export async function downloadRules(url) {
  const got = await fetchRulesText(url);
  fs.mkdirSync(dataPath(), { recursive: true });
  fs.writeFileSync(dataPath('rules.txt'), got.text);
  return { url: got.url, kb: Math.round(got.text.length / 1024) };
}

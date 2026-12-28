// Writes src/app-addresses.ts: the addresses Claude and ChatGPT publish for the
// requests they send to MCP servers, so that the hosted server can give each of
// them a limit that fits many people (src/callers.ts). OpenAI's list changes:
// run this before a release.
//
//   node scripts/app-addresses.mjs           write the file
//   node scripts/app-addresses.mjs --check   say whether it is up to date (exit 1 if not)
import { readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';

const SOURCES = {
  CLAUDE: 'https://platform.claude.com/docs/en/api/ip-addresses.md',
  CHATGPT: 'https://openai.com/chatgpt-connectors.json',
};
const file = new URL('../src/app-addresses.ts', import.meta.url);

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

/** Only well-formed ranges, none wide enough to take in much of the internet. */
function ranges(list, from) {
  for (const r of list) {
    const [address, bits] = String(r).split('/');
    const family = isIP(address);
    if (!family || !/^\d{1,3}$/.test(bits ?? '') || Number(bits) > (family === 4 ? 32 : 128) || Number(bits) < (family === 4 ? 16 : 32)) {
      throw new Error(`${from}: unexpected range ${JSON.stringify(r)}`);
    }
  }
  if (!list.length || list.length > 2000) throw new Error(`${from}: ${list.length} ranges`);
  return [...new Set(list)].sort();
}

// Anthropic's page: the code blocks between "Outbound IP addresses" and the next section.
const outbound = /\n## Outbound IP addresses\n([\s\S]*?)\n## /.exec(await get(SOURCES.CLAUDE))?.[1] ?? '';
const claude = ranges([...outbound.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].flatMap(m => m[1].trim().split(/\s+/)), SOURCES.CLAUDE);
const chatgpt = ranges(
  JSON.parse(await get(SOURCES.CHATGPT)).prefixes.map(p => p.ipv4Prefix ?? p.ipv6Prefix), SOURCES.CHATGPT,
);

const constant = (name, list) => `/** ${SOURCES[name]} */\nexport const ${name}: readonly string[] = [\n${list.map(r => `  '${r}',`).join('\n')}\n];\n`;
const text = `// Written by scripts/app-addresses.mjs: do not edit by hand.\n\n${constant('CLAUDE', claude)}\n${constant('CHATGPT', chatgpt)}`;
let old = '';
try { old = readFileSync(file, 'utf8'); } catch { /* the first run */ }
const counts = `Claude ${claude.length} ranges, ChatGPT ${chatgpt.length}`;
if (process.argv.includes('--check')) {
  console.log(old === text ? `Up to date: ${counts}.` : 'Out of date: run node scripts/app-addresses.mjs.');
  process.exitCode = old === text ? 0 : 1;
} else {
  writeFileSync(file, text);
  console.log(`${old === text ? 'No change' : 'Written'}: ${counts}.`);
}

// kie.ai live check — the full maintenance routine in one command:
//
//   1. Docs-index diff   — pages added/removed on docs.kie.ai since the last run
//                          (the most reliable new-model signal; cached in .live-check/)
//   2. Drift watch       — pricing drift, slug liveness (with a key), catalog groups
//   3. Watch-list probes — REAL calls to models known to be down upstream, so we
//                          notice when they come back (failures are not billed)
//   4. Dependency audit  — npm audit summary
//
// Writes live-check-report.md (gitignored) and prints it. Run from your machine:
// GitHub-hosted runners can't fetch kie.ai pages (see drift-watch).
//
//   npm run live-check            (KIE_API_KEY from env, else ~/.claude.json kie-art)

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiKeyFromClaudeConfig } from '../test/harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.live-check');
const KEY = process.env.KIE_API_KEY || apiKeyFromClaudeConfig();
const H = KEY ? { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' } : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Models that were failing upstream at last check. A success here means the MCP
// can be updated (e.g. unpause ElevenLabs). Keep probes cheap — a failure costs 0.
export const WATCH_LIST = [
  {
    // generate_tts was unpaused 2026-12-07 (TTS works again). Probe dialogue next;
    // the old TTS probe used voice "Rachel", which kie no longer accepts, so it
    // kept "failing" after ElevenLabs had recovered. A success costs ~0.15 cr.
    label: 'ElevenLabs Text-to-Dialogue (still paused in the MCP)',
    model: 'elevenlabs/text-to-dialogue-v3',
    input: { dialogue: [{ text: 'Live check.', voice: 'Liam' }, { text: 'Still here.', voice: 'Laura' }] },
    onRecovery: 'ElevenLabs dialogue works again — remove generate_dialogue from ELEVENLABS_TOOLS in server.mjs (and re-test audio_isolation / speech_to_text provider=elevenlabs) and release.',
  },
  {
    label: 'GPT Image 2.6 Economy — GIF output (failing since launch, 2026-11-05)',
    model: 'gpt-image-2-6/economy-text-to-image',
    input: { prompt: 'A cartoon cat waving its paw, simple looping animation', output_format: 'gif' },
    onRecovery: 'Economy GIF mode works — remove the ⚠️ GIF note from the gpt-image-2-6/economy-* descriptions (data/registry-image.mjs) and release a patch.',
  },
  {
    label: 'GPT Image 2.6 Economy — image-to-image (failing since launch, 2026-11-05)',
    model: 'gpt-image-2-6/economy-image-to-image',
    input: { prompt: 'The same image as a watercolor painting', input_urls: ['https://static.aiquickdraw.com/tools/example/vidu-q4-ref-1.png'] },
    onRecovery: 'Economy image-to-image works — remove its ⚠️ launch-failure note in data/registry-image.mjs and release a patch.',
  },
];

// Pure: which docs pages appeared / disappeared between two llms.txt snapshots.
export function diffDocsIndex(prevText, nextText) {
  const pages = (t) => new Map(
    [...String(t).matchAll(/\[([^\]]+)\]\((https:\/\/docs\.kie\.ai\/(?!cn\/)[^)]+\.md)\)/g)].map((m) => [m[2], m[1]]),
  );
  const a = pages(prevText);
  const b = pages(nextText);
  const short = (u) => u.replace('https://docs.kie.ai/', '');
  return {
    added: [...b].filter(([u]) => !a.has(u)).map(([u, title]) => ({ page: short(u), title })),
    removed: [...a].filter(([u]) => !b.has(u)).map(([u, title]) => ({ page: short(u), title })),
    count: b.size,
  };
}

// Chat/LLM docs paths — out of scope for this media MCP.
const CHAT_PATH = /\/market\/(claude|chat|codex|grok|deepseek|kimi|moonshot)[\/-]|\/market\/gemini\/gemini-\d|\/market\/common\//;

// Pure: given [{ page, title, model }] scraped from docs and the MCP's source
// text, return the media models the MCP doesn't reference anywhere. STATELESS —
// unlike the docs-index diff, it can't be "used up" by an earlier run that moved
// the baseline without acting (that's how GPT Image 2.6 / Kling 4.0 Flash /
// Nemotron slipped past the weekly check in Nov 2026).
// Pages kie marks `deprecated: true` (retired models it still documents, e.g. Kling
// V2.1 Master since Nov 2026) are skipped: the MCP removes those on purpose.
export function findUnsupportedModels(pages, sourceText) {
  return pages.filter((p) => p.model && !p.deprecated && !CHAT_PATH.test(`/${p.page}`) && !sourceText.includes(`'${p.model}'`));
}

// Pure: read a docs page's model slug and deprecated flag. null model = the page
// didn't come back as the OpenAPI markdown (the docs site sometimes serves its
// HTML shell to scripted fetches).
export function parseDocsPage(text) {
  const t = String(text);
  return { model: t.match(/^\s+model: ([a-z0-9][a-z0-9._\/-]+)\s*$/m)?.[1] || null, deprecated: /^\s+deprecated: true\s*$/m.test(t) };
}

async function unsupportedSection(llmsText) {
  const urls = [...new Set([...String(llmsText).matchAll(/\[([^\]]+)\]\((https:\/\/docs\.kie\.ai\/market\/[^)]+\.md)\)/g)]
    .filter((m) => !CHAT_PATH.test(m[2])).map((m) => `${m[2]}\t${m[1]}`))].map((x) => x.split('\t'));
  const pages = [];
  const get = (url) => fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  for (let i = 0; i < urls.length; i += 12) {
    await Promise.all(urls.slice(i, i + 12).map(async ([url, title]) => {
      let p = parseDocsPage(await get(url));
      for (let a = 0; !p.model && a < 2; a++) { await sleep(1500 * (a + 1)); p = parseDocsPage(await get(url)); }
      pages.push({ page: url.replace('https://docs.kie.ai/', ''), title, ...p });
    }));
  }
  // A page that never returned its spec could hide a new model — say so instead of passing silently.
  const unread = pages.filter((p) => !p.model && !/\/(common|file-upload)\b|get-task|callback|quickstart/i.test(p.page));
  const src = ['server.mjs', ...readdirSync(join(ROOT, 'data')).filter((f) => f.endsWith('.mjs')).map((f) => `data/${f}`)]
    .map((f) => readFileSync(join(ROOT, f), 'utf8')).join('\n');
  const missing = findUnsupportedModels(pages, src);
  const unreadNote = unread.length ? `\n⚠️ ${unread.length} page(s) could not be read after 3 tries, so they were NOT checked: ${unread.map((p) => p.page).join(', ')}` : '';
  const deprecated = pages.filter((p) => p.deprecated).length;
  const skipped = deprecated ? ` (${deprecated} deprecated page${deprecated > 1 ? 's' : ''} skipped)` : '';
  if (!missing.length) return `### 🧩 Docs models not in the MCP\nNone — all ${pages.filter((p) => p.model && !p.deprecated).length} media model pages are covered${skipped}.${unreadNote}`;
  return [`### 🧩 Docs models not in the MCP (${missing.length})`, ...missing.map((p) => `- **${p.title}** — \`${p.model}\` (${p.page})`),
    `_Stateless check: lists every docs model slug the registry never mentions, regardless of earlier runs${skipped}._${unreadNote}`].join('\n');
}

async function docsSection() {
  const res = await fetch('https://docs.kie.ai/llms.txt', { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
  if (!res?.ok) return '### 📚 Docs index\nCould not fetch docs.kie.ai/llms.txt.';
  const next = await res.text();
  mkdirSync(CACHE, { recursive: true });
  const prevPath = join(CACHE, 'llms.txt');
  const prev = existsSync(prevPath) ? readFileSync(prevPath, 'utf8') : null;
  writeFileSync(prevPath, next);
  if (!prev) return `### 📚 Docs index\nBaseline saved (${diffDocsIndex('', next).count} pages). The next run will show what changed.`;
  const d = diffDocsIndex(prev, next);
  if (!d.added.length && !d.removed.length) return `### 📚 Docs index\nNo changes (${d.count} pages).`;
  return [
    `### 📚 Docs index — ${d.added.length} added, ${d.removed.length} removed (${d.count} pages)`,
    ...d.added.map((p) => `- ➕ **${p.title}** — ${p.page}`),
    ...d.removed.map((p) => `- ➖ ${p.title} — ${p.page}`),
    '_Chat-model pages (claude/, chat/, gemini/ chat, grok/) are out of scope for this media MCP._',
  ].join('\n');
}

function driftSection() {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/drift-watch.mjs')], {
    cwd: ROOT, env: { ...process.env, ...(KEY ? { KIE_API_KEY: KEY } : {}) }, encoding: 'utf8', timeout: 15 * 60 * 1000,
  });
  const body = (r.stdout || '').replace(/^DRIFT_FINDINGS=.*$/m, '').replace(/^# 🔭 kie\.ai drift watch\n*/m, '').trim();
  return `### 🔭 Drift watch\n${body || `drift-watch produced no output (${(r.stderr || '').split('\n')[0]})`}`;
}

async function probe(entry) {
  const c = await (await fetch('https://api.kie.ai/api/v1/jobs/createTask', { method: 'POST', headers: H, body: JSON.stringify({ model: entry.model, input: entry.input }) })).json().catch(() => ({}));
  if (!c.data?.taskId) return `- ❌ ${entry.label}: create failed (${c.code} ${c.msg})`;
  for (let i = 0; i < 45; i++) {
    await sleep(4000);
    const d = (await (await fetch(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${c.data.taskId}`, { headers: H })).json().catch(() => ({}))).data || {};
    if (d.state === 'success') return `- ✅ **${entry.label}: WORKING again** (${d.creditsConsumed} cr). ${entry.onRecovery}`;
    if (d.state === 'fail') return `- ❌ ${entry.label}: still failing — "${d.failMsg}" (0 cr)`;
  }
  return `- ⏳ ${entry.label}: no result after 3 min`;
}

async function watchSection() {
  if (!H) return '### 👀 Watch list\nSkipped — no KIE_API_KEY.';
  const lines = await Promise.all(WATCH_LIST.map(probe));
  return `### 👀 Watch list (models down upstream at last check)\n${lines.join('\n')}`;
}

function auditSection() {
  const r = spawnSync('npm', ['audit', '--json'], { cwd: ROOT, encoding: 'utf8' });
  try {
    const v = JSON.parse(r.stdout).metadata?.vulnerabilities || {};
    // metadata.vulnerabilities carries per-severity counts AND a `total` — don't add it twice.
    const total = v.total ?? Object.entries(v).filter(([k]) => k !== 'total').reduce((a, [, n]) => a + n, 0);
    const bySeverity = Object.entries(v).filter(([k, n]) => k !== 'total' && n).map(([k, n]) => `${n} ${k}`).join(', ');
    return `### 🔒 Dependencies\n${total ? `⚠️ ${total} vulnerabilities (${bySeverity}) — run \`npm audit\`` : '✅ npm audit: 0 vulnerabilities'}`;
  } catch {
    return '### 🔒 Dependencies\nnpm audit unavailable.';
  }
}

async function main() {
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const llms = await fetch('https://docs.kie.ai/llms.txt', { headers: { 'User-Agent': 'Mozilla/5.0' } }).then((r) => r.text()).catch(() => '');
  const [docs, unsupported, watch] = await Promise.all([docsSection(), unsupportedSection(llms), watchSection()]);
  const report = [`# 🩺 kie.ai live check — ${stamp} UTC`, unsupported, docs, driftSection(), watch, auditSection()].join('\n\n');
  writeFileSync(join(ROOT, 'live-check-report.md'), report + '\n');
  console.log(report);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error('live-check failed:', e.message); process.exit(1); });
}

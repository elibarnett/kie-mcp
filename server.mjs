#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { writeFileSync, existsSync, mkdirSync, readdirSync, statSync, appendFileSync, readFileSync } from 'fs';
import { join, basename, dirname, isAbsolute } from 'path';
import { createServer } from 'http';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { lookup as dnsLookup } from 'dns/promises';
import { fileURLToPath } from 'url';
import { realpathSync } from 'fs';

import { ELEVENLABS_VOICES, DEFAULT_VOICE_ID } from './data/voices.mjs';
import { PRICING, PRICING_ESTIMATED, PROMPT_CAPS, PRICE_TIERS } from './data/pricing.mjs';
import { PROFILES, inferProfile } from './data/profiles/index.mjs';
import { MODEL_REGISTRY } from './data/registry-image.mjs';
import { VIDEO_MODEL_REGISTRY } from './data/registry-video.mjs';
import { AUDIO_TOOLS_REGISTRY } from './data/registry-audio.mjs';

// True when this file is the process entrypoint (`node server.mjs`, `npx
// kie-mcp`, a global bin, …), false when imported by tests. Gates the side
// effects — the missing-key exit and the transport startup — so the module can
// be imported to unit-test the pure helpers. See issue #41.
//
// Must resolve symlinks on BOTH sides: npx and global installs launch via a bin
// symlink (`.bin/kie-mcp -> ../kie-mcp/server.mjs`), so process.argv[1] is the
// symlink path while import.meta.url is the realpath. A plain === compare fails
// there and the transport never starts — i.e. the server silently appears
// "down" for every npx user (regression that shipped 4.4.2–4.6.2).
function isEntrypoint(argv1, importMetaUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return argv1 === fileURLToPath(importMetaUrl);
  }
}
const isMainModule = isEntrypoint(process.argv[1], import.meta.url);

const API_BASE = 'https://api.kie.ai';
const API_KEY = process.env.KIE_API_KEY;
const PROJECT_ROOT = process.env.KIE_PROJECT_ROOT || process.cwd();
const RAW_DIR = join(PROJECT_ROOT, 'kie/assets/raw');
// kie.ai rejects (some) Suno generation requests without a callBackUrl even
// though results are equally available by polling. We poll, so the callback
// only needs to exist as a field — set KIE_CALLBACK_URL to receive real ones.
const SUNO_CALLBACK_URL = process.env.KIE_CALLBACK_URL || 'https://example.com/kie-mcp-callback';

// kie.ai restricts ElevenLabs TTS/dialogue to this curated voice set —
// arbitrary ElevenLabs voice IDs are rejected with "This voice is not
// within the range of allowed options". Catalog scraped from
// docs.kie.ai/market/elevenlabs/text-to-speech-turbo-2-5 (2026-06-11);
// both TTS models and text-to-dialogue-v3 share it.

// Accepts a curated voice ID or case-insensitive voice name ("Bella",
// "Viking Bjorn"). Throws with the full catalog on a miss so tool callers
// can self-correct without burning a kie request.
function resolveVoice(value) {
  if (!value) return DEFAULT_VOICE_ID;
  const v = String(value).trim();
  if (ELEVENLABS_VOICES.some((x) => x.id === v)) return v;
  const byName = ELEVENLABS_VOICES.find((x) => x.name.toLowerCase() === v.toLowerCase());
  if (byName) return byName.id;
  const catalog = ELEVENLABS_VOICES.map((x) => `${x.name}${x.vibe ? ` — ${x.vibe}` : ''} (${x.id})`).join('\n');
  throw new Error(`Voice "${value}" is not in kie.ai's allowed voice set (arbitrary ElevenLabs voice IDs are rejected upstream). Pick a name or ID from:\n${catalog}`);
}

if (isMainModule && !API_KEY) {
  console.error('KIE_API_KEY environment variable is required');
  process.exit(1);
}

if (!existsSync(RAW_DIR)) mkdirSync(RAW_DIR, { recursive: true });

// Per-call output directory (issue #24). The MCP server's cwd is not the
// caller's — agents in other worktrees need downloads landing in THEIR tree.
function resolveOutputDir(args) {
  const dir = args?.download_dir;
  if (!dir) return RAW_DIR;
  if (typeof dir !== 'string' || !isAbsolute(dir)) {
    throw new Error(`download_dir must be an absolute path (got ${JSON.stringify(dir)}). The MCP server's working directory is not the caller's, so a relative path is ambiguous — pass the full path.`);
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Strip any directory components a caller sneaks into filename (also blocks ../ traversal).
function sanitizeFilename(name) {
  return name == null ? name : basename(String(name));
}

// Real image format from magic bytes — never trust the extension. kie's upload
// host serves files with a Content-Type derived from the NAME, and Veo I2V
// rejects a JPEG served as image/png with a misleading "unable to generate
// audio" failure (reported 2026-09-24; Kling/Grok tolerate the mismatch).
const IMAGE_MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
function sniffImageExt(buf) {
  const ext = sniffFileExt(buf);
  return ext && IMAGE_MIME[ext] ? ext : null;
}
// Real media format from magic bytes (images, video, audio, MIDI), or null.
function sniffFileExt(buf) {
  if (!buf || buf.length < 12) return null;
  const ascii = (a, b) => buf.toString('ascii', a, b);
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'MThd') return 'mid';
  if (ascii(0, 4) === '%PDF') return 'pdf';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return 'aac'; // ADTS
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'qt  ') return 'mov';
    if (/^M4A|^M4B/.test(brand)) return 'm4a';
    return 'mp4';
  }
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) /* MPEG audio, layer bits != 00 (excludes AAC ADTS) */) return 'mp3';
  return null;
}
// Extensions that are fine for a sniffed format (container aliases etc.).
const EXT_OK = {
  jpg: ['jpg', 'jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'], wav: ['wav', 'wave'],
  mid: ['mid', 'midi'], mov: ['mov', 'mp4', 'm4v'], mp4: ['mp4', 'm4v', 'mov'],
  m4a: ['m4a', 'mp4', 'aac'], mp3: ['mp3'], pdf: ['pdf'], ogg: ['ogg', 'oga', 'opus'],
  flac: ['flac'], webm: ['webm', 'mkv'], aac: ['aac', 'm4a'],
};
// Make a filename's extension agree with the bytes. Unknown formats pass
// through untouched. Returns { name, renamedFrom? }.
function fixMediaFilename(name, buf) {
  const real = sniffFileExt(buf);
  if (!real || !name) return { name };
  const m = name.match(/^(.*?)(\.[A-Za-z0-9]+)?$/);
  const cur = (m[2] || '').slice(1).toLowerCase();
  if (EXT_OK[real].includes(cur)) return { name };
  return { name: `${m[1]}.${real}`, renamedFrom: name };
}
const fixImageFilename = fixMediaFilename;
// SSRF guard: is this URL's host (or anything it resolves to) private,
// loopback, link-local (incl. the 169.254.169.254 cloud metadata endpoint) or
// otherwise not a public internet address? Unresolvable → treated as private.
function isPrivateIp(ip) {
  const a = String(ip).toLowerCase();
  if (a === '::1' || a === '::' || a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd')) return true;
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
  const m = v4.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const [x, y] = [Number(m[1]), Number(m[2])];
  return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31)
    || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127);
}
async function isPrivateUrl(url) {
  let host;
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return true;
    host = u.hostname.replace(/^\[|\]$/g, '');
  } catch { return true; }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return true;
  if (isPrivateIp(host)) return true;
  try {
    const addrs = await dnsLookup(host, { all: true });
    return addrs.some((r) => isPrivateIp(r.address));
  } catch { return true; }
}

// Best-effort remote check: does the URL's served Content-Type match its bytes?
// Returns { ok: true } or { ok: false, served, actual } — network trouble counts
// as ok (never block a generation on a flaky probe).
async function checkImageUrlType(url, timeoutMs = 8000) {
  if (await isPrivateUrl(url)) return { ok: true }; // never probe internal addresses (kie will reject them anyway)
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-31' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: true };
    const served = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer()).subarray(0, 32);
    const actual = sniffImageExt(buf);
    if (!actual || !served.startsWith('image/')) return { ok: true };
    return served === IMAGE_MIME[actual] ? { ok: true } : { ok: false, served, actual: IMAGE_MIME[actual] };
  } catch {
    return { ok: true };
  }
}

function renameNote(from, to) {
  return from ? `\n⚠️ Renamed ${from} → ${to}: the file's bytes are ${to.split('.').pop().toUpperCase()}, not what the extension said. kie serves uploads with a Content-Type taken from the name, and Veo image-to-video rejects a mismatch.` : '';
}

// Normalize + validate base64 before sending it to kie's uploader, whose atob()
// rejects anything non-conformant with an opaque doubled "Base64 decoding
// failed" error (issue #62). Handles the real-world ways a payload arrives
// dirty: a `data:<mime>;base64,` prefix, whitespace/newlines inserted by
// encoders or the MCP transport, and base64url (`-`/`_`). Returns
// { data, ext } on success or { error } with an actionable message — so a
// truncated/corrupt payload gets a clear "re-send / use file_url" hint instead
// of kie's soup.
function normalizeBase64(input) {
  if (typeof input !== 'string' || !input) return { error: 'base64_data is empty.' };
  let s = input;
  let ext = null;
  const dataUri = s.match(/^data:([\w.+-]+\/([\w.+-]+));base64,(.*)$/s);
  if (dataUri) { ext = dataUri[2].replace('jpeg', 'jpg').replace('mpeg', 'mp3'); s = dataUri[3]; }
  s = s.replace(/\s+/g, '');           // drop wrapping/newlines/spaces
  s = s.replace(/-/g, '+').replace(/_/g, '/');  // base64url → base64
  const body = s.replace(/=+$/, '');
  const bad = body.match(/[^A-Za-z0-9+/]/);
  if (bad) {
    return { error: `base64_data has an invalid character (${JSON.stringify(bad[0])}) at position ${bad.index} — it was likely corrupted in transit. Re-send the exact base64, or use file_url with a public URL instead.` };
  }
  if (s.length % 4 !== 0) {
    return { error: `base64_data length is ${s.length}, not a multiple of 4 — the payload was likely truncated in transit (tool arguments above ~11.7K chars are unreliable, #68). Use file_path with the local file's absolute path instead — the server reads the bytes itself, immune to truncation.` };
  }
  return { data: s, ext };
}

// ─── Pricing Reference ───
// 1 credit ≈ $0.005 USD. Costs are approximate and may vary with bulk discounts (10% bonus at high tiers).
// Video costs scale with duration — listed cost is per-second unless noted as flat.

// Models whose PRICING numbers are inferred rather than officially disclosed by kie.ai.
// Surfaced as "(estimate — pricing not officially disclosed)" in cost display so users
// know not to budget against it exactly.
//
// Veo family: numbers above are empirically measured (2026-06-01) on a single config
// (8s 720p 16:9 T2V with audio). Kept in PRICING_ESTIMATED because the per-second rate
// MAY vary across other resolutions/durations/aspect ratios — we only probed one
// config per tier. HappyHorse + Gemini Omni rates were never officially disclosed by
// kie.ai (research-derived); flagged for the same reason.


// Prompt length caps per API slug, scraped from docs.kie.ai schema maxLength
// fields on 2026-07-11 (issue #27) — kie rejects over-limit prompts with a
// bare 422, so we enforce them client-side with a clear message instead.
// Absent = docs state no limit; per-entry maxPromptChars (set inline in the
// registry) takes precedence over this table. Only documented values here —
// no guesses.

// ── Spending guard (v5.8.0): estimate_only / max_credits / KIE_MAX_CREDITS_PER_CALL ──
// Best-effort pre-submit estimate for a tool call, in credits. Returns
// { credits, basis, uncertain } or null when the call is free/unpriced.
const GEMINI_TTS_KEYS = { pro: 'google/gemini-2-5-pro-tts', 'flash-3.8': 'google/gemini-3-8-flash-tts', 'flash-lite': 'google/gemini-3-8-flash-lite-tts' };
function tierPrice(key, opts = {}) {
  const t = PRICE_TIERS[key];
  if (!t) return { price: PRICING[key], tier: null };
  const v = opts[t.opt] ?? Object.keys(t.prices).find((k) => t.prices[k] === PRICING[key]);
  // Variant tables: audio on (PixVerse) or video input (Kling 4.0) change the rate.
  if (t.audio && opts[t.audio.opt] && t.audio.prices[v] !== undefined) return { price: t.audio.prices[v], tier: `${t.opt}=${v}, audio on` };
  if (t.videoInput && opts[t.videoInput.opt]?.length && t.videoInput.prices[v] !== undefined) return { price: t.videoInput.prices[v], tier: `${t.opt}=${v}, with video input`, videoInput: true };
  if (v !== undefined && t.prices[v] !== undefined) return { price: t.prices[v], tier: `${t.opt}=${v}` };
  return { price: PRICING[key], tier: 'default tier' };
}
function estimateCallCredits(name, args = {}) {
  const opts = args.model_options || {};
  const fmt = (n) => Math.round(n * 100) / 100;
  if (name === 'generate_image') {
    const id = args.model || 'gpt4o';
    const def = MODEL_REGISTRY[id];
    const key = PRICING[id] !== undefined ? id : def?.apiModel;
    let { price, tier } = tierPrice(id, opts);
    // MiniMax H3 Image with an exact width × height is billed by total pixels (> 4.5 MP = the 4K tier).
    if (id.startsWith('minimax-h3/') && opts.width && opts.height) {
      const big = opts.width * opts.height > 4500000;
      price = PRICE_TIERS[id].prices[big ? '4K' : '2K']; tier = `${opts.width}×${opts.height} → ${big ? '4K' : '1K/2K'} tier`;
    }
    // Ideogram 4.6 Dev: billed by OUTPUT size — a custom width × height above 2048 × 2048 px is the 4K tier.
    // Presets are all ≤ 2048²; edit "auto" keeps the source image's size, which the MCP cannot see.
    let sizeUnknown = false;
    if (id.startsWith('ideogram/v4-6-dev-')) {
      const big = opts.width && opts.height && opts.width * opts.height > 2048 * 2048;
      price = PRICE_TIERS[id].prices[big ? '4K' : '2K'];
      tier = opts.width && opts.height ? `${opts.width}×${opts.height} → ${big ? '4K' : '2K'} tier` : '≤ 2048×2048 → 2K tier';
      sizeUnknown = id === 'ideogram/v4-6-dev-edit' && !(opts.width && opts.height) && !['square_hd', 'square', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'].includes(args.aspect_ratio);
      if (sizeUnknown) tier = 'auto = the source image\'s size; 10 cr if it is above 2048×2048 px';
    }
    const p = price ?? PRICING[key];
    if (typeof p !== 'number') return null;
    // Kling Image 4.0: per output image × count, + 0.5 cr per reference image or element (T2I has none).
    if (id === 'kling-4-0/image') {
      const n = Number(opts.count) || (opts.mode === 'series' ? 2 : 1);
      const refs = (args.image_urls?.length || 0) + (opts.elements?.length || 0);
      return { credits: fmt(p * n + 0.5 * refs), basis: `${id} (${tier}): ${p} cr × ${n} image${n > 1 ? 's' : ''}${refs ? ` + 0.5 cr × ${refs} reference${refs > 1 ? 's' : ''}` : ''}`, uncertain: true };
    }
    if (id === 'kling-4-0/long-image') {
      const res = opts.resolution === '1k' ? '1k' : '2k';
      const webpage = String(opts.skill || 'ecommerce').toLowerCase() === 'webpage';
      const table = webpage ? { '1k': 99, '2k': 107.5 } : { short: { '1k': 42.5, '2k': 51 }, medium: { '1k': 84.5, '2k': 99 }, long: { '1k': 141, '2k': 155 } }[opts.length || 'medium'] || { '1k': 84.5, '2k': 99 };
      const inputs = webpage ? [opts.style_image, opts.subject_image].filter(Boolean).length : (args.image_urls?.length || 0);
      return { credits: fmt(table[res] + 0.5 * inputs), basis: `${id} (${webpage ? 'webpage' : `ecommerce, ${opts.length || 'medium'}`}, ${res}): ${table[res]} cr per long image${inputs ? ` + 0.5 cr × ${inputs} input image${inputs > 1 ? 's' : ''}` : ''}`, uncertain: true };
    }
    // Some edit models bill every input image on top of the output (Seedream 5.5, MiniMax H3 Image).
    const perInput = PRICE_TIERS[id]?.perInputImage;
    if (perInput) {
      const n = Math.max(args.image_urls?.length || 0, 1);
      return { credits: fmt(p + perInput * n), basis: `${id}${tier ? ` (${tier})` : ''}: ${p} cr per image + ${perInput} cr × ${n} input image${n > 1 ? 's' : ''}`, uncertain: PRICING_ESTIMATED.has(id) };
    }
    return { credits: fmt(p), basis: `${id}${tier ? ` (${tier})` : ''}: ${p} cr per image`, uncertain: sizeUnknown || PRICING_ESTIMATED.has(id) || PRICING_ESTIMATED.has(key) };
  }
  if (name === 'generate_video') {
    const id = args.model || 'veo-3/text-to-video';
    const def = VIDEO_MODEL_REGISTRY[id];
    const res = id === 'bytedance/seedance-2-5' && opts.draft ? { ...opts, resolution: '480p' } : opts;
    const { price, tier, videoInput } = tierPrice(id, res);
    const p = price ?? PRICING[def?.apiModel];
    if (typeof p !== 'number') return null;
    if (def?.billedOnAudio && def.billedSeconds?.(opts)) {
      const secs = def.billedSeconds(opts);
      return { credits: fmt(p * secs), basis: `${id}${tier ? ` (${tier})` : ''}: ${p} cr/s × ${secs}s (billed on the real output length)`, uncertain: !opts.duration };
    }
    if (def?.billedOnAudio) {
      const secs = Number(opts.audio_duration) || 15;
      return { credits: fmt(p * secs), basis: `${id}: ${p} cr/s × ${opts.audio_duration ? `${secs}s of audio` : 'the audio length (assumed 15s — pass model_options.audio_duration for a real estimate)'}`, uncertain: !opts.audio_duration };
    }
    const inVid = PRICE_TIERS[id]?.inputVideo;
    if (inVid) {
      // Output seconds at the output rate + reference-video seconds at the input rate (HappyWan).
      const res = opts[PRICE_TIERS[id].opt] ?? Object.keys(PRICE_TIERS[id].prices)[0];
      const auto = Number(opts.duration) === -1 || (opts.duration === undefined && opts.reference_task_type === 'edit');
      const dur = auto ? 15 : Number(opts.duration ?? def?.options?.duration?.default ?? 5) || 5;
      const hasIn = opts[inVid.opt]?.length > 0;
      const inSecs = hasIn ? Math.ceil(Number(opts.input_video_seconds) || dur) : 0;
      const inRate = inVid.prices[res] ?? p;
      const parts = [`${p} cr/s × ${dur}s${auto ? ' (duration -1: the model picks the length — 15s assumed)' : ''}`];
      if (hasIn) parts.push(`${inRate} cr/s × ${inSecs}s of reference video${opts.input_video_seconds ? '' : ' (assumed ≈ output — pass model_options.input_video_seconds)'}`);
      return { credits: fmt(p * dur + inRate * inSecs), basis: `${id} (${tier}): ${parts.join(' + ')}`, uncertain: true };
    }
    // duration -1 = the model picks the length (billed on the real one): assume the longest, so max_credits stays safe.
    const autoLen = Number(opts.duration) === -1 || (opts.duration === undefined && opts.omni_reference_task_type === 'edit');
    const maxLen = def?.options?.duration?.max || 15;
    if (videoInput) {
      const dur = autoLen ? maxLen : Number(opts.duration ?? def?.options?.duration?.default ?? 5) || 5;
      return { credits: fmt(p * dur * 2), basis: `${id} (${tier}): ${p} cr/s × (output ${dur}s${autoLen ? ' — duration -1, longest assumed' : ''} + input video, assumed ≈ output)`, uncertain: true };
    }
    if (id === 'bytedance/seedance-2-5-draft') return { credits: fmt(p * 5), basis: `${p} cr/s × the draft's duration (assumed 5s; billed on the real length)`, uncertain: true };
    if (autoLen) return { credits: fmt(p * maxLen), basis: `${id}${tier ? ` (${tier})` : ''}: ${p} cr/s × ${maxLen}s (duration -1: the model picks the length — the longest assumed; billed on the real one)`, uncertain: true };
    const dur = Number(opts.duration ?? def?.options?.duration?.default ?? 5) || 5;
    return { credits: fmt(p * dur), basis: `${id}${tier ? ` (${tier})` : ''}: ${p} cr/s × ${dur}s`, uncertain: PRICING_ESTIMATED.has(id) };
  }
  if (name === 'seedream_layer_decompose' && args.tier === 'nb3') {
    // Nano Banana 3: per output layer incl. the background; 3-6 layers ("auto" usually 3-6 — 4 assumed).
    const res = ['2K', '4K', '8K'].includes(args.size) ? args.size : '1K';
    const per = PRICE_TIERS['nano-banana-3-layer-decomposition'].prices[res];
    const fixed = args.layer_prompts?.length || (Number.isInteger(args.num_layers) ? args.num_layers : null);
    const layers = fixed || 4;
    return { credits: fmt(per * layers), basis: `nano-banana-3-layer-decomposition (${res}): ${per} cr per output layer × ${fixed ? `${layers} layers` : '~4 layers (auto returns 3-6 — set num_layers to pin it)'} — the real layer count decides`, uncertain: true };
  }
  if (name === 'nano_banana_segment') {
    const res = args.resolution || '1K';
    const per = PRICE_TIERS['nano-banana-3-segment'].prices[res] ?? 4;
    const n = Math.max(args.objects?.length || 0, 1);
    return { credits: fmt(per * n), basis: `nano-banana-3-segment (${res}): ${per} cr per output image × ${n} object${n > 1 ? 's' : ''}`, uncertain: true };
  }
  if (name === 'seedream_layer_decompose' && args.tier === '5.5') {
    // Seedream 5.5: per output image by size tier ("auto" bills at the 2K rate) + 1.44 cr for the input image.
    const per = ['1K', '1.5K'].includes(args.size) ? 3.6 : 6.3;
    const layers = Math.min(args.prompt ? 3 : 12, args.max_images || 100);
    return { credits: fmt(per * layers + 1.44), basis: `${per} cr per output layer × ~${layers} layers (${args.prompt ? 'typical for a named split' : 'a prompt-less split can return many — cap it with max_images'}) + 1.44 cr input image — the real layer count decides`, uncertain: true };
  }
  if (name === 'upscale_image' && args.model === 'nano-banana-3') {
    const { price, tier } = tierPrice('nano-banana-3-upscale', { resolution: args.resolution || '2K' });
    return { credits: price, basis: `nano-banana-3-upscale (${tier}): ${price} cr per upscaled image`, uncertain: PRICING_ESTIMATED.has('nano-banana-3-upscale') };
  }
  if (name === 'upscale_image') {
    const f = String(args.upscale_factor ?? '2');
    const p = { 1: 1.5, 2: 1.5, 4: 4, 8: 12 }[f] ?? 1.5;
    return { credits: p, basis: `kie/image-upscale ${f}x: billed by OUTPUT pixels — 1.5 cr ≤ 4.19 MP, 4 cr ≤ 16.78 MP, 12 cr ≤ 67.11 MP (${p} cr assumes a ~1 MP source)`, uncertain: true };
  }
  if (name === 'upscale_video') {
    const res = args.resolution || '2K';
    const p = { '1080P': 1.5, '2K': 3, '4K': 6 }[res] ?? 3;
    const secs = Number(args.video_seconds) || 60;
    return { credits: fmt(p * secs), basis: `video/upscale ${res}: ${p} cr per second of input × ${args.video_seconds ? `${secs}s` : 'up to 60s (the maximum; pass video_seconds for a real estimate)'}`, uncertain: !args.video_seconds };
  }
  if (name === 'seedream_layer_decompose') {
    const flash = args.tier === 'flash';
    const per = flash ? 3.24 : (args.size === '2K' ? 14 : 7);
    const layers = args.prompt ? 3 : 12;
    return { credits: fmt(per * layers), basis: `${per} cr per output layer × ~${layers} layers (${args.prompt ? 'typical for a named split' : 'a prompt-less split can return ~12'}) — the real layer count decides`, uncertain: true };
  }
  if (name === 'generate_gemini_tts') {
    const key = GEMINI_TTS_KEYS[args.model] || 'google/gemini-3-1-flash-tts';
    const text = args.text || (args.dialogue_turns || []).map((t) => t.text || '').join(' ');
    const minutes = Math.max(String(text).trim().split(/\s+/).filter(Boolean).length / 150, 0.1);
    return { credits: fmt(PRICING[key] * minutes), basis: `${key}: ~${PRICING[key]} cr/min × ~${fmt(minutes)} min of speech (token-billed upstream)`, uncertain: true };
  }
  if (name === 'speech_to_text' && args.provider !== 'elevenlabs') {
    const min = Number(args.audio_minutes) || 60;
    return { credits: fmt(PRICING['nvidia/nemotron-3-5-transcribe'] * min), basis: `Nemotron 3.5: 0.3 cr per minute × ${args.audio_minutes ? `${min} min` : 'up to 60 min (the maximum; pass audio_minutes for a real estimate)'}`, uncertain: !args.audio_minutes };
  }
  if (name === 'separate_vocals' && args.type && args.type !== 'separate_vocal') {
    return { credits: 50, basis: `separate_vocals type=${args.type}: 50 cr (multi-stem)`, uncertain: args.type === 'split_stem_advanced' };
  }
  const key = AUDIO_TOOLS_REGISTRY[name]?.pricingKey;
  const p = key && PRICING[key];
  if (typeof p !== 'number' || p === 0) return null;
  if (['veo_extend', 'runway_extend'].includes(name)) {
    const dur = Number(args.duration) || 8;
    return { credits: fmt(p * dur), basis: `${key}: ${p} cr/s × ~${dur}s`, uncertain: true };
  }
  return { credits: fmt(p), basis: `${key}: ${p} cr per call`, uncertain: PRICING_ESTIMATED.has(key) };
}
const DEFAULT_MAX_CREDITS = Number(process.env.KIE_MAX_CREDITS_PER_CALL) || null;
// Tools that spend credits get the guard params injected into their schema.
const GUARDED_TOOLS = new Set(['generate_image', 'generate_video', 'seedream_layer_decompose', 'generate_gemini_tts',
  ...Object.entries(AUDIO_TOOLS_REGISTRY).filter(([, v]) => (PRICING[v.pricingKey] ?? 0) > 0).map(([k]) => k)]);
const GUARD_PROPS = {
  estimate_only: { type: 'boolean', description: 'Return the estimated credit cost WITHOUT submitting anything. Use before expensive runs (video, 4K, 1080p upgrades, layer splits).' },
  max_credits: { type: 'number', description: 'Refuse to submit if the estimated cost exceeds this many credits (overrides KIE_MAX_CREDITS_PER_CALL). Estimates come from published rates; kie bills the actual amount.' },
};
// Returns a tool result to send INSTEAD of running the call, or null to proceed.
function spendGuard(name, args = {}) {
  if (!GUARDED_TOOLS.has(name)) return null;
  const cap = typeof args.max_credits === 'number' ? args.max_credits : DEFAULT_MAX_CREDITS;
  if (!args.estimate_only && !cap) return null;
  const est = estimateCallCredits(name, args);
  const line = est ? `~${est.credits} credits (~$${(est.credits * 0.005).toFixed(2)}) — ${est.basis}${est.uncertain ? ' [estimate]' : ''}` : 'no published price for this call — cost unknown';
  if (args.estimate_only) {
    return { content: [{ type: 'text', text: `💰 Estimated cost for ${name}: ${line}\nNothing was submitted. Re-run without estimate_only to generate.` }] };
  }
  if (est && est.credits > cap) {
    return { content: [{ type: 'text', text: `🛑 Not submitted: estimated ${est.credits} credits exceeds max_credits=${cap}.\n${line}\nLower the resolution/duration, pick a cheaper model, or raise max_credits.` }], isError: true };
  }
  return null;
}

function getCostEstimate(modelId, durationSec) {
  const perUnit = PRICING[modelId];
  if (perUnit === 0) return 'free (0 credits)';
  if (!perUnit) return null;
  const note = PRICING_ESTIMATED.has(modelId) ? ' (estimate — pricing not officially disclosed)' : '';
  // Image models and flat-rate entries
  if (!durationSec) return `~${perUnit} credits (~$${(perUnit * 0.005).toFixed(3)})${note}`;
  // Per-second video models
  const total = Math.round(perUnit * durationSec);
  return `~${total} credits (~$${(total * 0.005).toFixed(2)}) for ${durationSec}s${note}`;
}

// Cost line for a COMPLETED task. Prefers the actual `creditsConsumed` kie
// reports (ground truth — varies with the real resolution/duration/config) over
// the PRICING-table estimate, which is wrong whenever the caller deviates from
// the default config (issue #42). Falls back to the labeled estimate when the
// field is absent. Logs a [pricing-drift] warning when actual diverges >25% from
// the table so the registry numbers can be corrected (feeds the drift watch, #44).
function formatCost(modelId, pollResult, durationSec) {
  const actual = pollResult?.creditsConsumed;
  if (typeof actual === 'number') {
    const perUnit = PRICING[modelId];
    if (typeof perUnit === 'number' && perUnit > 0) {
      const expected = durationSec ? Math.round(perUnit * durationSec) : perUnit;
      if (expected > 0 && Math.abs(actual - expected) / expected > 0.25) {
        console.error(`[pricing-drift] ${modelId}: actual ${actual} cr vs table ${expected} cr${durationSec ? ` (${perUnit}/s × ${durationSec}s)` : ''}`);
      }
    }
    return `${actual} credits (~$${(actual * 0.005).toFixed(3)}) [actual]`;
  }
  return getCostEstimate(modelId, durationSec) || 'unknown';
}

// Coerce a duration value to the type a model's `options.duration` spec declares
// (issue #28). Returns { value } on success, or { error } when a numeric spec
// receives a non-number. A null/undefined spec or value passes the raw through.
function coerceDuration(durSpec, raw) {
  if (!durSpec || raw === undefined || raw === null) return { value: raw };
  const wantsString = durSpec.type === 'string' || (durSpec.enum?.length && durSpec.enum.every((e) => typeof e === 'string'));
  if (wantsString) return { value: String(raw) };
  const n = Number(raw);
  if (Number.isNaN(n)) return { error: `duration ${JSON.stringify(raw)} is not a number.` };
  return { value: n };
}

// Validate user-supplied args/model_options against the model's declared schema.
// Returns null if OK, or an error string describing the first violation.
// Runs the cheap checks the MCP SDK's low-level Server doesn't enforce: aspectRatios
// membership, options-level enum / min / max, and per-model prompt length caps
// (`modelDef.maxPromptChars`). Keeps API roundtrips for real failures.
function validateModelOptions(modelDef, args, model_options, modelId) {
  if (modelDef.aspectRatios?.length && args.aspect_ratio && !modelDef.aspectRatios.includes(args.aspect_ratio)) {
    return `aspect_ratio "${args.aspect_ratio}" not supported by this model. Allowed: ${modelDef.aspectRatios.join(', ')}`;
  }
  // Entries without an explicit apiModel use their registry key as the API slug
  const promptCap = modelDef.maxPromptChars ?? PROMPT_CAPS[modelDef.apiModel] ?? PROMPT_CAPS[modelId];
  if (promptCap && typeof args.prompt === 'string' && args.prompt.length > promptCap) {
    return `prompt exceeds this model's documented max of ${promptCap} chars (got ${args.prompt.length}) — kie.ai would reject it with a bare 422. Shorten the prompt or pick a model with a higher cap (seedance-2 family takes 20000).`;
  }
  const opts = modelDef.options || {};
  for (const [k, spec] of Object.entries(opts)) {
    const v = model_options?.[k];
    if (v === undefined || v === null) continue;
    if (spec.enum?.length) {
      // duration enums are commonly strings; compare loosely against the string form too
      if (!spec.enum.includes(v) && !spec.enum.includes(String(v))) {
        return `model_options.${k} = ${JSON.stringify(v)} not in allowed values: ${spec.enum.map(e => JSON.stringify(e)).join(', ')}`;
      }
    }
    if (spec.type === 'number' && typeof v === 'number') {
      if (typeof spec.min === 'number' && v < spec.min) return `model_options.${k} = ${v} below min ${spec.min}`;
      if (typeof spec.max === 'number' && v > spec.max) return `model_options.${k} = ${v} above max ${spec.max}`;
    }
  }
  return null;
}

// ─── Model Registry ───
// Each model defines: endpoint, how to build the request body, and valid options.
// Models using the generic createTask endpoint go through /api/v1/jobs/createTask.
// GPT-4o and Flux Kontext have dedicated endpoints.


// ─── Video Model Registry ───
// Video models use either dedicated endpoints or the generic /api/v1/jobs/createTask endpoint.
// Models with type='dedicated' have their own generate + poll endpoints.
// Models with type='market' go through createTask and poll via /api/v1/jobs/recordInfo.

// ─── Audio Tools Registry (metadata for list_models, not for request building) ───

// ─── Helpers ───

// Session task log. In-memory array, mirrored to an append-only JSONL file so
// list_tasks and the recovery path (check_task/download_result) survive a
// server restart — a crash mid-generation is exactly when recovery matters
// (issue #43). Each push and status change appends a line; on load, entries are
// deduped by taskId keeping the last occurrence.
const taskHistory = [];
const TASK_LOG_PATH = join(PROJECT_ROOT, 'kie/assets/task-history.jsonl');
const TASK_LOG_CAP = 500; // entries kept in memory / after compaction

// Parse JSONL task-log text into a deduped, capped, chronological array.
// Pure — the file I/O wrappers below use it, and it's unit-tested. Last write
// for a given taskId wins (captures the terminal status); malformed lines are
// skipped.
function parseTaskLog(text, cap = TASK_LOG_CAP) {
  const byId = new Map();
  const noId = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && e.taskId != null) { byId.delete(e.taskId); byId.set(e.taskId, e); }
    else if (e) noId.push(e);
  }
  const all = [...noId, ...byId.values()];
  return all.slice(-cap);
}

// Append one entry to the task log; never throws (persistence must not break a
// generation). Best-effort.
function appendTaskLog(entry) {
  try {
    if (!existsSync(RAW_DIR)) mkdirSync(RAW_DIR, { recursive: true });
    appendFileSync(TASK_LOG_PATH, JSON.stringify(entry) + '\n');
  } catch { /* best-effort */ }
}

// Push an entry into the in-memory history AND persist it. Replaces bare
// taskHistory.push at every call site.
function trackTask(entry) {
  taskHistory.push(entry);
  appendTaskLog(entry);
  return entry;
}

// Task-history model names → PRICING keys (Suno tools log short op names).
const SPEND_PRICE_ALIASES = {
  'suno/lyrics': 'suno/generate-lyrics', 'suno/wav': 'suno/convert-to-wav', 'suno/sounds': 'suno/generate-sounds',
  'suno/vocal-removal': 'suno/separate-vocals', 'suno/cover': 'suno/cover-audio', 'suno/mp4': 'suno/create-music-video',
  'suno/extend': 'suno/extend-music', 'suno/midi': 'suno/generate-midi', 'suno/mashup': 'suno/generate-mashup',
  'suno/persona': 'suno/generate-persona', 'gemini-omni/voice': 'gemini-omni/voice-create',
};
function spendPriceKey(model = '') {
  if (SPEND_PRICE_ALIASES[model]) return SPEND_PRICE_ALIASES[model];
  if (/^suno-V/.test(model)) return 'suno-music'; // generate_music logs `suno-${version}`
  return model;
}

// Pure: total spend over a window of task-history entries. Actual credits when
// recorded; otherwise a PRICING estimate (flagged). Failed/timed-out tasks are
// counted separately (kie normally refunds failures). Unit-tested.
function summarizeSpend(entries, { days = 7, groupBy = 'model', now = Date.now() } = {}) {
  const since = now - days * 86400000;
  const groups = new Map();
  const totals = { actual: 0, estimated: 0, tasks: 0, unpriced: 0, failed: 0 };
  for (const e of entries) {
    const t = Date.parse(e.createdAt || '');
    if (!Number.isFinite(t) || t < since) continue;
    if (['failed', 'timeout'].includes(e.status) && typeof e.credits !== 'number') { totals.failed++; continue; }
    const key = groupBy === 'day' ? (e.createdAt || '').slice(0, 10) : (e.model || 'unknown');
    const g = groups.get(key) || { key, tasks: 0, actual: 0, estimated: 0, unpriced: 0 };
    g.tasks++; totals.tasks++;
    if (typeof e.credits === 'number') { g.actual += e.credits; totals.actual += e.credits; }
    else if (typeof PRICING[spendPriceKey(e.model)] === 'number') { const p = PRICING[spendPriceKey(e.model)]; g.estimated += p; totals.estimated += p; }
    else { g.unpriced++; totals.unpriced++; }
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort(groupBy === 'day'
    ? (a, b) => b.key.localeCompare(a.key)               // newest day first
    : (a, b) => (b.actual + b.estimated) - (a.actual + a.estimated)); // biggest spender first
  return { rows, totals, days, groupBy };
}

// Store kie's actual creditsConsumed on the task's history entry once known
// (poll success or check_task). Persisted, so spend_report survives restarts.
function recordTaskCredits(taskId, rec) {
  const credits = rec?.creditsConsumed;
  if (typeof credits !== 'number' || !taskId) return;
  for (let i = taskHistory.length - 1; i >= 0; i--) {
    const e = taskHistory[i];
    if (e.taskId !== taskId) continue;
    if (e.credits !== credits) {
      e.credits = credits;
      e.completedAt = e.completedAt || new Date().toISOString();
      appendTaskLog(e);
    }
    return;
  }
}

// Load persisted history into memory at startup, and compact the file if it has
// grown well past the cap. Best-effort; a missing/corrupt file just starts empty.
function loadTaskHistory() {
  try {
    if (!existsSync(TASK_LOG_PATH)) return;
    const text = readFileSync(TASK_LOG_PATH, 'utf8');
    const entries = parseTaskLog(text);
    // Bulk-restore into memory WITHOUT re-appending (these lines are already in
    // the log). NB: must be taskHistory.push, not trackTask — trackTask takes a
    // single entry and re-persists it, which the #43 helper-conversion sed
    // wrongly applied here, so only the first persisted task restored. (#53)
    taskHistory.push(...entries);
    // Compact if the raw line count is much larger than what we keep.
    const lineCount = text.split('\n').filter((l) => l.trim()).length;
    if (lineCount > TASK_LOG_CAP * 4) {
      writeFileSync(TASK_LOG_PATH, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
  } catch { /* best-effort */ }
}

if (isMainModule) loadTaskHistory();

// Thrown when kie.ai returns a 2xx response whose body is not valid JSON.
// Observed empirically on /api/v1/jobs/recordInfo for tasks in interim
// (non-terminal) states — terminal-state responses parse cleanly. Poll loops
// catch this and retry the next iteration rather than aborting the whole task.
class KieMalformedResponseError extends Error {
  constructor(text, status) {
    super(`kie.ai API returned non-JSON (HTTP ${status}): ${text.slice(0, 500)}`);
    this.name = 'KieMalformedResponseError';
    this.status = status;
  }
}

// ── Error taxonomy (issue #25) ──────────────────────────────────────────────
// Agents key retry logic off a machine-readable prefix instead of string-
// matching upstream prose. Three buckets:
//   [retryable]    transient upstream conditions — safe to retry the SAME call
//   [fatal-client] the request itself is wrong (validation, credits, auth) —
//                  retrying unchanged will fail identically; fix the input
//   [fatal-task]   the generation failed server-side after submission —
//                  typically not billed; safe to retry with changed inputs
// Poll timeouts use [recoverable] (see #21): the task may still succeed —
// poll with check_task, do NOT resubmit.
// kie.ai status codes (per docs): 200 OK, 401 auth, 402 credits, 404 not
// found, 422 validation, 429 rate limit, 433 sub-key limit, 455 maintenance,
// 500 server error, 501 generation failed, 505 feature disabled.
const RETRYABLE_CODES = new Set([429, 455, 500, 502, 503, 504]);
const FATAL_CLIENT_CODES = new Set([400, 401, 402, 404, 405, 413, 422, 433, 505]);
function classifyKieCode(code, msg = '') {
  const m = String(msg).toLowerCase();
  // kie overloads 500 for both transient hiccups and permanent validation
  // failures — the message disambiguates the known validation shapes.
  if (code === 500 && (m.includes('required') || m.includes('not within the range') || m.includes('allowed options') || m.includes('invalid'))) {
    return 'fatal-client';
  }
  if (RETRYABLE_CODES.has(code) || m.includes('try again later') || m.includes('server is busy')) return 'retryable';
  if (FATAL_CLIENT_CODES.has(code)) return 'fatal-client';
  return 'retryable'; // unknown upstream conditions default to retry-safe reads
}
function kieError(code, msg, raw) {
  const bucket = classifyKieCode(code, msg);
  const err = new Error(`[${bucket}] kie.ai API error code ${code}: ${msg || JSON.stringify(raw)}`);
  err.kieCode = code;
  err.bucket = bucket;
  return err;
}

// Concurrency gate for task-creation calls (issue #30): kie rate-limits
// concurrent generations per account (429, plus a documented ~20-generation
// cap) and field reports measured failure rates climbing with parallelism.
// Queue excess creations here instead of surfacing upstream failures.
// Tune with KIE_MAX_CONCURRENT (default 4).
const MAX_CONCURRENT = Math.max(1, Number(process.env.KIE_MAX_CONCURRENT) || 4);
let creationsInFlight = 0;
const creationQueue = [];
async function withCreationSlot(fn) {
  if (creationsInFlight >= MAX_CONCURRENT) {
    console.error(`[kie-mcp] concurrency gate: ${creationsInFlight} creations in flight (cap ${MAX_CONCURRENT}) — queued`);
    await new Promise((resolve) => creationQueue.push(resolve));
  }
  creationsInFlight++;
  try {
    return await fn();
  } finally {
    creationsInFlight--;
    const next = creationQueue.shift();
    if (next) next();
  }
}

function isCreationCall(method, path) {
  return method === 'POST' && (path === '/api/v1/jobs/createTask' || path.startsWith('/api/v1/generate/') || path === '/api/v1/generate' || path.startsWith('/api/v1/lyrics') || path.startsWith('/api/v1/wav') || path.startsWith('/api/v1/midi') || path.startsWith('/api/v1/mp4') || path.startsWith('/api/v1/vocal-removal') || path.startsWith('/api/v1/suno'));
}

// Single HTTP attempt against the kie API. Throws bucket-classified errors.
async function kieAttempt(method, path, body) {
  const url = `${API_BASE}${path}`;
  const opts = {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  console.error(`[kie-mcp] ${method} ${path}${body ? ' body=' + JSON.stringify(body).slice(0, 200) : ''}`);
  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new KieMalformedResponseError(text, res.status);
  }
  console.error(`[kie-mcp] ${method} ${path} → HTTP ${res.status}, code=${json.code}, msg=${json.msg}, keys=${Object.keys(json).join(',')}`);
  const failCode = res.status !== 200 ? res.status : (json.code && json.code !== 200 ? json.code : null);
  if (failCode) throw kieError(failCode, json.msg, json);
  return json;
}

async function kieRequest(method, path, body) {
  if (!isCreationCall(method, path)) return kieAttempt(method, path, body);
  // Creations go through the concurrency gate and get bounded submission
  // retries WHILE HOLDING THE SLOT — creation failed means nothing was
  // billed, so retrying the submission is safe (issues #25/#30). 429/433
  // rate-limit responses retry too: that's the gate's whole reason to exist.
  return withCreationSlot(async () => {
    const delays = [2000, 5000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await kieAttempt(method, path, body);
      } catch (err) {
        const rateLimited = err.kieCode === 429 || err.kieCode === 433;
        if ((err.bucket === 'retryable' || rateLimited) && attempt < delays.length) {
          console.error(`[kie-mcp] ${rateLimited ? 'rate-limited' : 'retryable failure'} on creation (${err.kieCode}) — retry ${attempt + 1}/${delays.length} in ${delays[attempt] / 1000}s`);
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        throw err;
      }
    }
  });
}

// ── Suno transport (Oct 2026 migration) ──
// kie moved the Suno API onto the market endpoint (/api/v1/jobs/createTask with
// ai-music-api/* models, snake_case inputs, results via /jobs/recordInfo). The
// old endpoints still work (docs: deprecated: false), so tools keep building
// their legacy camelCase bodies and sunoCreate translates. KIE_SUNO_API=legacy
// switches everything back. Not migrated (stay legacy): MIDI (new API delivers
// notes only via callback), mashup (new API takes uploaded URLs, not audioIds),
// and the voice-clone trio (needs a human recording to verify the new flow).
const SUNO_MARKET = process.env.KIE_SUNO_API !== 'legacy';
const SUNO_MARKET_MODELS = {
  '/api/v1/generate': 'ai-music-api/generate',
  '/api/v1/generate/sounds': 'ai-music-api/sounds',
  '/api/v1/generate/extend': 'ai-music-api/extend',
  '/api/v1/generate/upload-cover': 'ai-music-api/upload-and-cover-audio',
  '/api/v1/generate/upload-extend': 'ai-music-api/upload-and-extend-audio',
  '/api/v1/generate/add-instrumental': 'ai-music-api/add-instrumental',
  '/api/v1/generate/add-vocals': 'ai-music-api/add-vocals',
  '/api/v1/generate/replace-section': 'ai-music-api/replace-section',
  '/api/v1/lyrics': 'ai-music-api/generate-lyrics',
  '/api/v1/wav/generate': 'ai-music-api/convert-to-wav-format',
  '/api/v1/vocal-removal/generate': 'ai-music-api/separate-vocals',
  '/api/v1/mp4/generate': 'ai-music-api/create-music-video',
  '/api/v1/generate/generate-persona': 'ai-music-api/generate-persona',
  '/api/v1/style/generate': 'ai-music-api/boost-music-style',
  '/api/v1/generate/get-timestamped-lyrics': 'ai-music-api/timeStamped-lyrics',
  '/api/v1/suno/cover/generate': 'ai-music-api/cover-generate',
};
// Suno Speech (ai-music-api/speech): Simple = prompt only; Advanced = script + optional
// direction. kie answers a mixed request with a bare 422, so reject it here with a reason.
function buildSpeechInput(args = {}) {
  const { prompt, script, tone, variety, vocal_gender, background_music } = args;
  const advanced = { tone, variety, vocal_gender, background_music };
  const usedAdvanced = Object.keys(advanced).filter((k) => advanced[k] !== undefined);
  if (script && prompt) return { error: 'generate_speech: pass EITHER prompt (Simple — the model writes the script) OR script (Advanced — your exact words), not both.' };
  if (!script && !prompt) return { error: 'generate_speech needs prompt (Simple mode) or script (Advanced mode).' };
  if (script) {
    if (script.length > 5000) return { error: `generate_speech: script is ${script.length} chars — the maximum is 5000.` };
    if (tone && tone.length > 1000) return { error: 'generate_speech: tone is limited to 1000 chars.' };
    if (variety !== undefined && (!Number.isInteger(variety) || variety < 0 || variety > 4)) return { error: 'generate_speech: variety must be an integer from 0 to 4.' };
    const input = { customMode: true, script };
    if (tone) input.tone = tone;
    if (variety !== undefined) input.variety = variety;
    if (vocal_gender) input.vocalGender = vocal_gender;
    if (background_music !== undefined) input.backgroundMusic = background_music;
    return { input };
  }
  if (usedAdvanced.length) return { error: `generate_speech: ${usedAdvanced.join(', ')} only work in Advanced mode — pass script (the exact words) instead of prompt.` };
  if (prompt.length > 3000) return { error: `generate_speech: prompt is ${prompt.length} chars — the maximum is 3000 (use script for longer text).` };
  return { input: { customMode: false, prompt } };
}

// Legacy-only fields with no market equivalent.
const SUNO_DROP_FIELDS = new Set(['callBackUrl', 'defaultParamFlag', 'vocalStart', 'vocalEnd']);
// Task IDs created on the market API — the poll helpers branch on this.
const sunoMarketTasks = new Set();

// customMode → custom_mode, infillStartS → infill_start_s, audioId → audio_id.
function camelToSnake(k) {
  return k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();
}
function sunoMarketInput(body) {
  const input = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (v === undefined || SUNO_DROP_FIELDS.has(k)) continue;
    input[camelToSnake(k)] = v;
  }
  return input;
}

// All Suno-family create calls go through here. Market mode translates the
// legacy body; legacy mode keeps the old endpoint (callBackUrl always present).
async function sunoCreate(path, body) {
  const model = SUNO_MARKET && SUNO_MARKET_MODELS[path];
  if (!model) return kieRequest('POST', path, { callBackUrl: SUNO_CALLBACK_URL, ...body });
  const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model, input: sunoMarketInput(body) });
  const taskId = result?.data?.taskId;
  if (taskId) sunoMarketTasks.add(taskId);
  return result;
}

// Market Suno track → the legacy sunoData shape every tool already reads.
function legacyTrack(t) {
  return {
    id: t.id, audioUrl: t.audio_url, streamAudioUrl: t.stream_audio_url, imageUrl: t.image_url,
    title: t.title, tags: t.tags, prompt: t.prompt, duration: t.duration, modelName: t.model_name, createTime: t.createTime,
  };
}
// Reshape a finished market record into what pollSunoTask callers expect.
function normalizeSunoMarketRecord(rec) {
  let rj = {};
  try { rj = typeof rec.resultJson === 'string' ? JSON.parse(rec.resultJson) : (rec.resultJson || {}); } catch { /* keep {} */ }
  const out = { ...rec, status: 'SUCCESS' };
  if (Array.isArray(rj.data)) out.sunoData = rj.data.map(legacyTrack);
  if (Array.isArray(rj.resultObject?.lyricsData)) out.sunoData = rj.resultObject.lyricsData;
  if (Array.isArray(rj.resultUrls)) out.images = rj.resultUrls; // cover-generate returns its images here
  return out;
}
// Records the actual credits on the task-history entry (feeds spend_report).
async function pollSunoMarket(taskId, ...rest) {
  const rec = await pollSunoMarketInner(taskId, ...rest);
  recordTaskCredits(taskId, rec);
  return rec;
}
async function pollSunoMarketInner(taskId, maxWaitMs) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const poll = await pollOnce('GET', `/api/v1/jobs/recordInfo?taskId=${taskId}`);
    const d = poll?.data;
    if (d?.state === 'success') return d;
    if (d?.state === 'fail') throw taskError(`Suno task failed: ${d.failMsg || 'unknown'}${d.failCode ? ` (code: ${d.failCode})` : ''}`, taskId);
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw taskError(`Suno task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

// Veo upscale endpoints return non-standard kie codes during polling that would
// cause kieRequest to throw mid-loop:
//   - 1080p (GET get-1080p-video): code 500 while processing, code 200 + resultUrl on success
//   - 4K    (POST get-4k-video):  code 422 on BOTH processing AND success (kie quirk),
//                                  with resultUrls populated on success
// Bypass kieRequest for these — fetch directly and parse without throwing.
async function fetchVeoUpscalePoll(method, path, body = null) {
  const opts = {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${API_BASE}${path}`, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null; // malformed JSON treated as "not ready" — retry next iteration
  }
}

// 1080p returns `resultUrl` (singular). 4K returns `resultUrls` (plural array). Be
// defensive against either, since kie's API is inconsistent here.
function extractUpscaleUrl(json) {
  if (!json?.data) return null;
  if (json.data.resultUrl) return json.data.resultUrl;
  if (Array.isArray(json.data.resultUrls) && json.data.resultUrls[0]) return json.data.resultUrls[0];
  return null;
}

// Polling endpoint config for dedicated models.
// Image models (GPT-4o, Flux Kontext) use successFlag-based polling.
// Video models (Veo, Runway) use their own status formats.
// Market models use the generic /api/v1/jobs/recordInfo endpoint.
const DEDICATED_POLL_ENDPOINTS = {
  // Image models
  'gpt4o': '/api/v1/gpt4o-image/record-info',
  'flux-kontext-pro': '/api/v1/flux/kontext/record-info',
  'flux-kontext-max': '/api/v1/flux/kontext/record-info',
  // Video models — poll endpoints looked up from VIDEO_MODEL_REGISTRY
};

// Resolve poll endpoint: check image dedicated endpoints first, then video model registry
function getPollEndpoint(modelId) {
  if (DEDICATED_POLL_ENDPOINTS[modelId]) return DEDICATED_POLL_ENDPOINTS[modelId];
  const videoDef = VIDEO_MODEL_REGISTRY[modelId];
  if (videoDef?.pollEndpoint) return videoDef.pollEndpoint;
  return null;
}

// Tolerant single-shot poll: returns null if kie.ai returned malformed JSON
// (a transient symptom observed on interim non-terminal states); rethrows
// anything else. The surrounding maxWaitMs still bounds total wait, so a
// persistently-broken endpoint will still time out cleanly.
async function pollOnce(method, path) {
  try {
    return await kieRequest(method, path);
  } catch (err) {
    if (err instanceof KieMalformedResponseError) {
      console.error(`[kie-mcp] transient malformed poll response (${path}); retrying next iteration.`);
      return null;
    }
    // Transient upstream flickers (429/455/5xx) mid-poll shouldn't abort a task
    // that is still running — the surrounding maxWaitMs still bounds total wait.
    if (err.bucket === 'retryable') {
      console.error(`[kie-mcp] transient poll failure (${err.message.slice(0, 120)}); retrying next iteration.`);
      return null;
    }
    throw err;
  }
}

// ElevenLabs on kie has failed every task (generic "Internal Error", 0 credits)
// since 2026-09-22 21:50 UTC — re-verified 2026-09-23, 09-28 and 10-05 on kie's
// own docs-example inputs. Fail fast with a pointer instead of a doomed round
// trip. Set to null (or KIE_ELEVENLABS_ENABLED=1) once kie restores it.
const ELEVENLABS_PAUSED = 'ElevenLabs on kie.ai has failed every request since 2026-09-22 (upstream "Internal Error"; nothing is charged).';
const ELEVENLABS_TOOLS = new Set(['generate_tts', 'generate_dialogue', 'audio_isolation', 'speech_to_text']);
const ELEVENLABS_FALLBACK = {
  generate_tts: 'Use generate_gemini_tts instead (30 voices, style direction; model "flash-3.8" ≈1.9 cr/min, "flash-lite" ≈1.3 cr/min).',
  generate_dialogue: 'Use generate_gemini_tts with speakers + dialogue_turns instead (up to 2 speakers).',
  audio_isolation: 'No kie alternative right now — clean the audio locally (e.g. ffmpeg afftdn/arnndn, or Demucs/UVR).',
  speech_to_text: 'Omit provider (or use provider="nemotron") — NVIDIA Nemotron 3.5 Transcribe, 0.3 cr/min.',
};

// Closest working substitute to suggest when a model's provider is down.
function upstreamFallback(model = '') {
  if (/^elevenlabs\/text-to-(speech|dialogue)/.test(model)) return 'generate_gemini_tts (Google voices; also does 2-speaker dialogue)';
  if (model === 'google/nano-banana-edit' || model === 'google/nano-banana') return 'nano-banana-2-1 (4 cr; pass the reference in image_urls)';
  return null;
}

// Tag an error with the task it belongs to so the top-level handler can append
// recovery guidance. stillRunning=true means the task was NOT observed to fail —
// it likely completes upstream (and is billed), so callers must poll, not re-submit.
function taskError(message, taskId, stillRunning = false) {
  const err = new Error(`[${stillRunning ? 'recoverable' : 'fatal-task'}] ${message}`);
  err.taskId = taskId;
  err.taskStillRunning = stillRunning;
  return err;
}

// Poll budgets by tool category, in seconds. One table instead of 25 hardcoded
// numbers (the old spread ran from an indefensible 60s for TTS to 900s for video).
// Override globally with KIE_POLL_BUDGET_<CATEGORY>=seconds, or per call with
// max_wait_seconds. See issue #22.
const POLL_BUDGET_DEFAULTS = { image: 600, video: 900, audio: 300, speech: 300 };
function pollBudgetMs(category, args) {
  const perCall = Number(args?.max_wait_seconds);
  if (perCall > 0) return Math.min(3600, Math.max(30, perCall)) * 1000;
  const env = Number(process.env[`KIE_POLL_BUDGET_${category.toUpperCase()}`]);
  if (env > 0) return env * 1000;
  return POLL_BUDGET_DEFAULTS[category] * 1000;
}

// Async-mode response: task submitted, caller polls on their own schedule.
function submitOnly(taskId, label, filename) {
  return { content: [{ type: 'text', text: [
    `🚀 Task submitted (wait=false) — not waiting for completion.`,
    `Model/tool: ${label}`,
    `Task ID: ${taskId}`,
    filename ? `Target filename: ${filename}` : '',
    ``,
    `Next steps:`,
    `  1. check_task task_id=${taskId}   (poll until State: success)`,
    `  2. download_result task_id=${taskId}${filename ? ` filename=${filename}` : ''}`,
    `The task is also tracked in list_tasks.`,
  ].filter(Boolean).join('\n') }] };
}

// Records the actual credits on the task-history entry (feeds spend_report).
async function pollTask(taskId, ...rest) {
  const rec = await pollTaskInner(taskId, ...rest);
  recordTaskCredits(taskId, rec);
  return rec;
}
async function pollTaskInner(taskId, maxWaitMs = 600000, modelId = null) {
  const dedicatedEndpoint = modelId && getPollEndpoint(modelId);
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    if (dedicatedEndpoint) {
      // Dedicated models use their own polling endpoint
      const result = await pollOnce('GET', `${dedicatedEndpoint}?taskId=${taskId}`);
      if (result) {
        const data = result.data || result;

        // successFlag-based models: GPT-4o, Flux Kontext, Veo
        // successFlag: 0=processing, 1=success, 2+=failed
        if (data.successFlag !== undefined) {
          if (data.successFlag === 1) {
            const normalized = { ...data, state: 'success' };
            // GPT-4o: response.result_urls (snake_case)
            if (data.response?.result_urls) {
              normalized.resultJson = JSON.stringify({ resultUrls: data.response.result_urls });
            }
            // Veo: response.resultUrls (camelCase)
            if (data.response?.resultUrls) {
              normalized.resultJson = JSON.stringify({ resultUrls: data.response.resultUrls });
            }
            // Flux Kontext: resultImageUrl at top level
            if (data.resultImageUrl) {
              normalized.resultJson = JSON.stringify({ resultImageUrl: data.resultImageUrl });
            }
            return normalized;
          }
          if (data.successFlag >= 2) {
            throw taskError(`Task failed (flag=${data.successFlag}): ${data.errorMessage || data.failMsg || 'Unknown'}`, taskId);
          }
        }
        // state-based models: Runway (same format as market models)
        else if (data.state) {
          if (data.state === 'success') return data;
          if (data.state === 'fail') throw taskError(`Task failed: ${data.failMsg || 'Unknown'} (code: ${data.failCode})`, taskId);
        }
      }
    } else {
      // Market models use the generic recordInfo endpoint
      const result = await pollOnce('GET', `/api/v1/jobs/recordInfo?taskId=${taskId}`);
      if (result) {
        const data = result.data || result;
        if (data.state === 'success') return data;
        if (data.state === 'fail') throw taskError(`Task failed: ${data.failMsg || 'Unknown'} (code: ${data.failCode})`, taskId);
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw taskError(`Task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

// Shared Suno polling — all Suno endpoints use the same poll pattern
// Suno operations whose result records live on their OWN record-info endpoint
// (NOT /generate/record-info, which returns data:null for them) with a
// `successFlag` + `response.<url fields>` shape. kie moved these at some point;
// polling /generate/record-info made these tools time out despite producing
// output. See issue #53.
const SUNO_RECORD_ENDPOINTS = {
  'suno/lyrics': '/api/v1/lyrics/record-info',
  'suno/wav': '/api/v1/wav/record-info',
  'suno/mp4': '/api/v1/mp4/record-info',
  'suno/midi': '/api/v1/midi/record-info',
  'suno/vocal-removal': '/api/v1/vocal-removal/record-info',
  // Voice API tasks (#20) — record has voiceId/status, no downloadable file.
  'suno/voice-validate': '/api/v1/voice/record-info',
  'suno/voice-generate': '/api/v1/voice/record-info',
  'suno/voice-regenerate': '/api/v1/voice/record-info',
};

// Recursively collect every http(s) URL string reachable in a value. Used to
// pull result URLs out of the specialized Suno records without hardcoding each
// operation's field names (wav → response.audioWavUrl, vocal-removal →
// response.{vocalUrl,instrumentalUrl,...} + originData[].audio_url, etc.).
function collectUrls(node, acc = []) {
  if (node == null) return acc;
  if (typeof node === 'string') { if (/^https?:\/\//.test(node)) acc.push(node); return acc; }
  if (Array.isArray(node)) { for (const v of node) collectUrls(v, acc); return acc; }
  if (typeof node === 'object') { for (const v of Object.values(node)) collectUrls(v, acc); return acc; }
  return acc;
}

// Poll a specialized Suno record endpoint until successFlag === 'SUCCESS'.
async function pollSunoRecord(taskId, recordPath, maxWaitMs = 300000) {
  if (sunoMarketTasks.has(taskId)) return pollSunoMarket(taskId, maxWaitMs); // extractResultUrls reads its resultJson
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const poll = await pollOnce('GET', `${recordPath}?taskId=${taskId}`);
    if (poll) {
      const d = poll.data || poll;
      if (d.errorCode || d.errorMessage) throw taskError(`Suno task failed: ${d.errorMessage || d.errorCode}`, taskId);
      if (d.successFlag === 'SUCCESS') return d;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw taskError(`Suno task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

// Download a flat list of URLs into outDir, naming take 0 = base.ext, take N =
// base-N.ext (reusing sunoTrackName so multi-stem results don't collide).
async function downloadUrlList(urls, outFilename, ext, outDir) {
  const files = [];
  for (let i = 0; i < urls.length; i++) {
    let p = join(outDir, sunoTrackName(outFilename, i, ext));
    if (existsSync(p)) console.error(`[kie-mcp] overwriting existing file: ${p}`);
    p = await downloadToFile(urls[i], p);
    files.push(p);
  }
  return files;
}

// Poll the Suno Voice API record endpoint until the task reaches one of
// `targetStates` (or a terminal failure). Status flow: wait_processing →
// processing_validate → wait_validating → success | fail | processing_validate_fail.
// Returns the record `data` (has voiceId on success). See issue #20.
async function pollVoiceUntil(taskId, targetStates, maxWaitMs = 300000) {
  const start = Date.now();
  const fails = new Set(['fail', 'processing_validate_fail']);
  while (Date.now() - start < maxWaitMs) {
    const poll = await pollOnce('GET', `/api/v1/voice/record-info?taskId=${taskId}`);
    if (poll) {
      const d = poll.data || poll;
      if (targetStates.includes(d.status)) return d;
      if (fails.has(d.status)) throw taskError(`Voice task failed (${d.status}): ${d.errorMessage || d.errorCode || 'unknown'}`, taskId);
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw taskError(`Voice task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

async function pollLegacyLyrics(taskId, maxWaitMs = 300000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const d = (await pollOnce('GET', `/api/v1/lyrics/record-info?taskId=${taskId}`))?.data;
    if (d?.status === 'SUCCESS') return { ...d, sunoData: d.response?.data || [] };
    if (d?.errorMessage || /FAIL|ERROR/i.test(d?.status || '')) throw taskError(`Lyrics task failed: ${d.errorMessage || d.status}`, taskId);
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw taskError(`Lyrics task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

// Records the actual credits on the task-history entry (feeds spend_report).
async function pollSunoTask(taskId, ...rest) {
  const rec = await pollSunoTaskInner(taskId, ...rest);
  recordTaskCredits(taskId, rec);
  return rec;
}
async function pollSunoTaskInner(taskId, maxWaitMs = 300000) {
  if (sunoMarketTasks.has(taskId)) return normalizeSunoMarketRecord(await pollSunoMarket(taskId, maxWaitMs));
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const poll = await pollOnce('GET', `/api/v1/generate/record-info?taskId=${taskId}`);
    if (poll) {
      const d = poll.data || poll;
      if (d.status === 'SUCCESS' || d.status === 'FIRST_SUCCESS') {
        // Some operations (e.g. sounds) nest results under data.response — lift
        // sunoData to the top so all callers can read pollResult.sunoData
        if (!d.sunoData && d.response?.sunoData) d.sunoData = d.response.sunoData;
        return d;
      }
      if (d.status === 'CREATE_TASK_FAILED' || d.status === 'GENERATE_AUDIO_FAILED')
        throw taskError(`Suno task failed: ${d.errorMessage || d.status}`, taskId);
      if (d.status === 'SENSITIVE_WORD_ERROR') throw taskError('Content filtered by Suno.', taskId);
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw taskError(`Suno task ${taskId} timed out after ${maxWaitMs / 1000}s of polling`, taskId, true);
}

// Resolve a task record regardless of which API family created it.
// Tries the endpoint implied by taskHistory first, then falls back through
// market (/jobs/recordInfo) and Suno (/generate/record-info). Needed so
// check_task / download_result work as the recovery path for ALL tools
// (Suno tasks are invisible to /jobs/recordInfo). See issue #21.
async function fetchTaskRecord(taskId) {
  const entry = taskHistory.find((t) => t.taskId === taskId);
  const attempts = [];
  // Specialized Suno records (wav/mp4/midi/vocal-removal) live on their own
  // endpoint — try it first when the task's op is known (issue #53).
  const special = entry?.model && SUNO_RECORD_ENDPOINTS[entry.model];
  if (special) attempts.push({ source: 'suno-record', path: `${special}?taskId=${taskId}` });
  const dedicated = entry?.model && getPollEndpoint(entry.model);
  if (dedicated) attempts.push({ source: 'dedicated', path: `${dedicated}?taskId=${taskId}` });
  if (entry?.model?.startsWith('suno')) {
    attempts.push({ source: 'suno', path: `/api/v1/generate/record-info?taskId=${taskId}` });
    attempts.push({ source: 'market', path: `/api/v1/jobs/recordInfo?taskId=${taskId}` });
  } else {
    attempts.push({ source: 'market', path: `/api/v1/jobs/recordInfo?taskId=${taskId}` });
    attempts.push({ source: 'suno', path: `/api/v1/generate/record-info?taskId=${taskId}` });
  }
  let lastErr = null;
  for (const a of attempts) {
    try {
      const result = await kieRequest('GET', a.path);
      const data = result.data || result;
      // A hit must look like a real record (state/status/successFlag present)
      if (data && (data.state !== undefined || data.status !== undefined || data.successFlag !== undefined)) {
        return { source: a.source, data, entry };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Task ${taskId} not found on any endpoint (market, suno${dedicated ? ', dedicated' : ''}).${lastErr ? ` Last error: ${lastErr.message}` : ''}`);
}

// Helper to download Suno tracks from sunoData array
// Filename for the index-th Suno take. Splits base/extension from the caller's
// filename no matter what shape it arrived in — the old extension-replace regex
// was a no-op when the filename didn't end in `.${ext}` (no extension, or a
// different one), collapsing every take onto the SAME path so take 2 silently
// overwrote take 1 on multi-take results (Suno music returns 2). See issue #23.
function sunoTrackName(outFilename, index, ext = 'mp3') {
  const m = outFilename.match(/^(.+)\.([A-Za-z0-9]{1,5})$/);
  const base = m ? m[1] : outFilename;
  const outExt = m ? m[2] : ext;
  return index === 0 ? `${base}.${outExt}` : `${base}-${index + 1}.${outExt}`;
}

async function downloadSunoTracks(sunoData, outFilename, ext = 'mp3', outDir = RAW_DIR) {
  const downloadedFiles = [];
  for (let i = 0; i < sunoData.length; i++) {
    const track = sunoData[i];
    const url = track.audioUrl || track.videoUrl || track.midiUrl || track.wavUrl;
    if (!url) continue;
    let trackPath = join(outDir, sunoTrackName(outFilename, i, ext));
    if (existsSync(trackPath)) console.error(`[kie-mcp] overwriting existing file: ${trackPath}`);
    trackPath = await downloadToFile(url, trackPath);
    downloadedFiles.push({ file: trackPath, title: track.title, duration: track.duration, id: track.id });
  }
  return downloadedFiles;
}

function extractResultUrls(result) {
  let urls = [];
  if (result.resultJson) {
    try {
      const p = typeof result.resultJson === 'string' ? JSON.parse(result.resultJson) : result.resultJson;
      urls = p.resultUrls || p.result_urls || [];
      // Market Suno music/extend/sounds: data = [{ audio_url, stream_audio_url, image_url, … }]
      // — take the audio files only (not cover images or stream URLs).
      if (Array.isArray(p.data) && p.data.some((t) => t?.audio_url)) {
        return [...new Set(p.data.map((t) => t.audio_url).filter(Boolean))];
      }
      if (p.resultObject?.url) urls.push(p.resultObject.url);
      // OmniHuman subject-detection returns resultObject.mask_urls
      if (Array.isArray(p.resultObject?.mask_urls)) urls.push(...p.resultObject.mask_urls);
      if (p.url) urls.push(p.url);
      // Flux kontext returns originImageUrl/resultImageUrl
      if (p.resultImageUrl) urls.push(p.resultImageUrl);
      if (p.info?.resultImageUrl) urls.push(p.info.resultImageUrl);
    } catch {
      if (typeof result.resultJson === 'string' && result.resultJson.startsWith('http')) {
        urls = [result.resultJson];
      }
    }
  }
  if (result.resultUrls) urls = [...urls, ...result.resultUrls];
  // Runway video: videoInfo.videoUrl
  if (result.videoInfo?.videoUrl) urls.push(result.videoInfo.videoUrl);
  // Specialized Suno records (wav/mp4/midi/vocal-removal) nest result URLs under
  // `response` with per-op field names — collect them all (issue #53).
  if (result.response && typeof result.response === 'object' && !result.response.sunoData) {
    urls.push(...collectUrls(result.response));
  }
  if (urls.length === 0 && result.url) urls = [result.url];
  // Deduplicate
  return [...new Set(urls)];
}

// Normalize any task-record shape into one state word: market `state`, Suno
// `status`, Veo numeric `successFlag`, or specialized-record string
// `successFlag` (wav/mp4/midi/vocal-removal — issue #53).
function normalizeTaskState(data) {
  if (data.state) return data.state;
  if (data.status) {
    const st = String(data.status).toLowerCase();  // Suno music is UPPER, Voice API is lower
    if (st === 'success' || st === 'first_success') return 'success';
    if (st.includes('fail') || st === 'sensitive_word_error') return 'fail';
    return 'generating';
  }
  if (data.successFlag === 'SUCCESS' || data.successFlag === 1) return 'success';
  if (data.successFlag === 'PENDING' || data.successFlag === 'PROCESSING') return 'generating';
  if (data.errorCode || (typeof data.successFlag === 'number' && data.successFlag >= 2)) return 'fail';
  return 'generating';
}

async function downloadToFile(url, destPath) {
  let downloadUrl = url;
  try {
    const dlResult = await kieRequest('POST', '/api/v1/common/download-url', { url });
    if (dlResult.data) downloadUrl = dlResult.data;
  } catch { /* direct download fallback */ }

  const response = await fetch(downloadUrl);
  if (!response.ok) throw new Error(`Download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // Never write one format under another's extension (a Seedream JPEG saved as
  // .png was later uploaded as image/png and broke Veo I2V, 2026-09-24). Save
  // under the real extension and report it on the tool result.
  const { name, renamedFrom } = fixMediaFilename(basename(destPath), bytes);
  const finalPath = renamedFrom ? join(dirname(destPath), name) : destPath;
  writeFileSync(finalPath, bytes);
  if (renamedFrom) {
    downloadNotes.getStore()?.push(`⚠️ Saved as ${name.split('.').pop().toUpperCase()}: ${finalPath} (requested ${renamedFrom} — the model returned ${name.split('.').pop().toUpperCase()} bytes). Use this path, not the requested one.`);
  }
  return finalPath;
}
// Per-tool-call collector for download rename notes (AsyncLocalStorage keeps
// concurrent HTTP-mode calls apart). handleCallTool appends them to the result.
const downloadNotes = new AsyncLocalStorage();

// ─── MCP Server ───

// ── Vertical profiles (issue #91): render a profile as an agent brief ──
// Pricing resolved live from PRICING; models referenced by a profile that are
// paused (or missing) get flagged instead of recommended.
function renderProfileBrief(profile, request) {
  const lines = [];
  lines.push(`# ${profile.name} — vertical brief`);
  lines.push(profile.summary);
  const ageDays = Math.round((Date.now() - new Date(profile.lastReviewed)) / 86400000);
  if (ageDays > 90) lines.push(`⚠️ Profile last reviewed ${profile.lastReviewed} (${ageDays} days ago) — model routing may be stale; cross-check with list_models.`);
  if (request) lines.push(`\nUser request: "${request}"`);
  lines.push('\n## Intake — ask ONLY what the request above leaves unanswered, conversationally (do not run this as a form):');
  for (const q of profile.intake) {
    const scope = q.appliesTo ? ` [only for: ${q.appliesTo.join(', ')}]` : '';
    lines.push(`- ${q.ask}${scope}\n    why: ${q.why}`);
  }
  lines.push('\n## Model routing (pick tier by budget/purpose; costs live from the pricing table):');
  for (const route of profile.routing) {
    lines.push(`- **${route.deliverable}**`);
    for (const [tier, t] of Object.entries(route.tiers)) {
      if (t.tool) {
        lines.push(`    ${tier}: ${t.tool} (tool)${t.note ? ` — ${t.note}` : ''}`);
        continue;
      }
      const def = MODEL_REGISTRY[t.model] || VIDEO_MODEL_REGISTRY[t.model];
      const price = PRICING[t.model] ?? (def && PRICING[def.apiModel]);
      const flag = !def ? ' ⚠️ UNKNOWN MODEL' : def.paused ? ' ⏸ PAUSED — do not use' : '';
      lines.push(`    ${tier}: ${t.model}${price != null ? ` (~${price} cr${(MODEL_REGISTRY[t.model]) ? '' : '/s'})` : ''}${flag}${t.note ? ` — ${t.note}` : ''}`);
    }
  }
  if (profile.promptFormulas) {
    lines.push('\n## Prompt formulas:');
    for (const [deliv, f] of Object.entries(profile.promptFormulas)) {
      lines.push(`- **${deliv}**: ${f.structure}`);
      if (f.example) lines.push(`    example: ${f.example}`);
      for (const [m, note] of Object.entries(f.perModel || {})) lines.push(`    ${m}: ${note}`);
      for (const pit of f.pitfalls || []) lines.push(`    ⚠ ${pit}`);
    }
  }
  if (profile.workflows?.length) {
    lines.push('\n## Workflows:');
    for (const w of profile.workflows) lines.push(`- **${w.name}**: ${w.steps.join(' → ')}`);
  }
  if (profile.qualityChecklist?.length) {
    lines.push('\n## Quality checklist (verify outputs against this):');
    for (const c of profile.qualityChecklist) lines.push(`- ${c}`);
  }
  return lines.join('\n');
}

const SERVER_INFO = { name: 'kie-art', version: '5.16.0' };
const SERVER_CAPS = { capabilities: { tools: {}, prompts: {} } };

// Handler functions — extracted so they can be registered on multiple server instances (HTTP sessions)
const handleListTools = async () => withGuardProps(await handleListToolsBase());
function withGuardProps(res) {
  for (const t of res.tools) {
    if (GUARDED_TOOLS.has(t.name) && t.inputSchema?.properties) Object.assign(t.inputSchema.properties, GUARD_PROPS);
  }
  return res;
}
const handleListToolsBase = async () => ({
  tools: [
    {
      name: 'generate_image',
      description: `Generate an image using kie.ai. TIP: for architecture/game-art/advertising/product-UI jobs, call profile_brief first — it returns the vertical's intake questions, routing, and prompt formulas. (60+ models). Downloads to kie/assets/raw/. MODEL GUIDE: Architecture/blueprints→gpt4o or nano-banana-2 (reasoning, 8cr). Cheap fast all-rounder→nano-banana-2-1 (4cr, ~13s; NB2 doubled to 8cr). Newest Google→nano-banana-3 (NEW Dec 2026: 4/6/9/18cr @1K/2K/4K/8K, 14 refs, transparent BG, mask_url inpainting, video_url reference). Game art/3D→seedream/4.5 or 5-lite. Character sheets→ideogram/character. Text/logos→ideogram/v3 (best text). Photo editing→flux-kontext-pro. Newest OpenAI→gpt-image-2-6/flare-* (NEW Nov 2026, ~6cr @1K, 16 ratios incl. 3:1) / sunburst-* (premium) / economy-* (5cr flat @1K, can return animated GIF); previous gen gpt-image-2-5/flare-* (6cr @1K, fast default) or gpt-image-2-5/sunburst-* (premium polish); both 1K-4K + transparent background (NEW). Newest Seedream→seedream/5-5-text-to-image (NEW Nov 2026: 3.6cr @1K, 6.3 @2K, transparent BG) / seedream/5-5-image-to-image (+1.44cr per input). Native 2K-8K, @image_N refs, named @elements, coherent 2-10 image series→kling-4-0/image (NEW Nov 2026: 11.3/17/28.3cr @2k/4k/8k per image, +0.5 per ref). E-commerce product detail page or web page design as one long image→kling-4-0/long-image (NEW, 42.5-155cr). Cheap 2K/4K→minimax-h3/text-to-image (NEW Nov 2026: 1.8cr @1K-2K, 5.5 @4K, exact custom sizes) / minimax-h3/image-edit (16 refs). Split any image into layers→seedream_layer_decompose tool (from 3.24cr/layer; tier "5.5", tier "nb3" NEW Dec 2026). Cut named objects out as transparent PNGs→nano_banana_segment tool (NEW Dec 2026, 4cr per object @1K). Generate-then-refine by named region→grok-imagine-image-2-0/text-to-image (4cr, #2 Arena T2I+edit) then grok_segment_map (free) + grok_image_edit (4cr; also edits ANY uploaded image via image_urls mode). Anime→qwen (3cr cheapest); qwen2-1/* (4cr, NEW) adds transparent BG, mask inpainting, 10-ref compositing. Fast drafts→nano-banana-2-lite (4cr, ~4s, NEW). Upscale→upscale_image tool (NEW: 2x/4x/8x, 1.5-12cr, keeps text) or recraft/crisp-upscale (0.5cr). BG removal→recraft/remove-background. Cheapest→flux-3/klein-text-to-image (1.6cr @1K, 4K up to 6.5cr, NEW) or flux-3/klein-edit-image (1.6cr, 10 free refs); z-image,qwen (3cr). Best quality→nano-banana-pro (24cr), flux-kontext-max (100cr). Use list_models filter="use-case" to explore.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          prompt: { type: 'string', description: 'Text prompt describing the image to generate' },
          model: {
            type: 'string',
            description: 'Model ID. Use list_models to see all available models and their options.',
            default: 'gpt4o',
          },
          aspect_ratio: {
            type: 'string',
            description: 'Aspect ratio (valid values depend on model — see list_models). Common: 1:1, 2:3, 3:2, 16:9, 9:16, 4:3, 3:4',
            default: '2:3',
          },
          image_urls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Reference/input image URLs for image-to-image models',
          },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
          filename: {
            type: 'string',
            description: 'Output filename (saved to kie/assets/raw/). Auto-generated if omitted.',
          },
          model_options: {
            type: 'object',
            description: 'Model-specific options (quality, resolution, seed, negative_prompt, etc). Use list_models to see available options per model.',
          },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'list_models',
      description: 'List all available kie.ai models with their aspect ratios and model-specific options',
      inputSchema: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: 'Filter models by name (e.g. "flux", "gpt", "seedream")' },
          verbose: { type: 'boolean', default: false, description: 'Show full option details for each model' },
        },
      },
    },
    {
      name: 'check_task',
      description: 'Check the status of a kie.ai generation task by taskId',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
      },
    },
    {
      name: 'list_tasks',
      description: 'List recent image generation tasks from this session',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', default: 10 } },
      },
    },
    {
      name: 'check_credits',
      description: 'Check remaining kie.ai account credits',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'spend_report',
      description: 'Where did the credits go? Totals kie.ai spend from this server\'s task history (kie/assets/task-history.jsonl under the project root) over the last N days, grouped by model or day. Uses the ACTUAL credits kie charged when known, looks up missing ones from kie (refresh), and falls back to published prices (marked "est."). Failed tasks are listed separately (kie normally refunds them).',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'number', default: 7, description: 'Look-back window in days' },
          group_by: { type: 'string', enum: ['model', 'day'], default: 'model' },
          refresh: { type: 'boolean', default: true, description: 'Look up actual charges from kie for tasks that lack them (up to 40 per call)' },
        },
      },
    },
    {
      name: 'download_result',
      description: 'Download a completed task result to kie/assets/raw/',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['task_id'],
      },
    },
    {
      name: 'list_raw_assets',
      description: 'List all files in kie/assets/raw/ waiting to be processed',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'generate_video',
      description: `Generate a video using kie.ai (85+ models). Downloads to kie/assets/raw/. MODEL GUIDE: Best cinematic→veo-3/text-to-video (50cr/s, audio). Fast+cheap→grok-imagine-video-1-5-preview (1.6-3cr/s, audio, NEW), wan/flash-image-to-video (6-8cr/s measured; alias of wan/2-6-flash). Budget cinematic→hailuo-standard (4cr/s). First→last-frame or anything-from-anything refs→gemini-omni/flash-1-1 (NEW, est. ~63cr per 4s clip). Budget multimodal refs→bytedance/seedance-2-mini (9.5cr/s @480p). 30s single takes→bytedance/seedance-2-5 (now up to 1080p; set model_options.draft=true for a 28cr/s 480p preview, then upgrade the approved take with bytedance/seedance-2-5-draft). Cheap or 4K image-to-video with audio→vidu-q4/image-to-video (7.2cr/s @540p … 62.4 @4K, NEW); 15-image refs→vidu-q4/reference-to-video. Budget all-rounder w/ audio+templates+extend→pixverse-v6 family (4-9.6cr/s, NEW; I2V is its strength; transition=first/last-frame morph). Higher-quality PixVerse without templates→pixverse-v6-max T2V/I2V (8.8cr/s @720p). Long single clips up to 60s with free audio→pixverse-v7/text-to-video or pixverse-v7/image-to-video (NEW Dec 2026: 7.2/14.2/28.4/53.4cr/s @480p/720p/1080p/2K). One model for T2V, first/last frame, 50-image/video/audio references, video edit and extend→happywan/video (NEW Dec 2026: 10/20/40cr/s @480P/720P/1080P, reference video seconds billed too) or happywan/video-prime (13.6/28/56cr/s). Multilingual lip-synced dialogue→happyhorse-1-1 T2V/I2V/R2V (NEW). 2K + stereo audio→minimax-h3 (8cr/s @768P, price halved Sept 2026). Per-shot scripted multi-shot→kling-3-omni (14cr/s @720p; transformation=restyle existing video). Long consistent-character clips (3-30s) with named @subjects, voices and reference videos→kling-4/reference-to-video (NEW, 28.5cr/s @720p); first→keyframes→last animation→kling-4/keyframe-to-video (NEW). Same at 720p for 40% less→kling-4-flash/reference-to-video (17cr/s, 3-20s, NEW Nov 2026); kling-4-flash/image-to-video from a first frame. Cheapest multimodal Google video→gemini-omni/flash-1-2 (NEW Nov 2026: 4/9/10/22cr/s @360p/720p/1080p/4K, any 3-15s, first→last frame, video edit; lengthen with gemini-omni/flash-1-2-extend). Cheaper long Seedance takes→bytedance/seedance-2-5-flash (NEW Nov 2026: 18.5cr/s @480p, 41 @720p, 4-30s, audio). Long takes WITH dialogue/SFX on a budget→ltx/2-5-fast-text-to-video (NEW Nov 2026: 6-20s, 10.8/15.6/22.8cr/s @720p/1080p/1440p, multi-shot; also -image-to-video) or ltx/2-5-pro-* (14.4/20.4cr/s, ≤10s). Music video / talking head from your own audio→ltx/2-5-fast-audio-to-video (NEW, same rates, billed on the audio length). Next-gen Wan draft→wan/3-0-video (8cr/s @480P, NEW). Fast Kling→kling/v3-turbo (18cr/s, audio, NEW). Image-to-video→veo-3/image-to-video (include a sound cue like "SFX: room tone" — Veo I2V intermittently fails its audio pass without one; images must be served with their real Content-Type, upload via upload_file), kling/image-to-video. Avatar/talking head→longcat/avatar-1-6 (NEW Dec 2026: 6/12cr/s @480p/720p, 1-180s audio, single subject) or omnihuman-2-0 (Oct 2026: 14cr/s, up to 5-min audio, half of 1.5's price), omnihuman-1-5 (multi-person masks, 1080p), kling/ai-avatar-pro, infinitalk/from-audio. Re-dub existing footage→volcengine/video-to-video-lip-sync (8cr/s, NEW). Motion control→kling/motion-control, wan/animate-move. Extend video→use veo_extend or runway_extend tools. NOTE: Sora 2 family removed (OpenAI API sunset Sept 2026). Use list_models filter="use-case" to explore.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          prompt: { type: 'string', description: 'Video description prompt' },
          model: {
            type: 'string',
            description: 'Model ID (e.g. "veo-3/text-to-video", "kling/image-to-video", "wan/3-0-video")',
            default: 'veo-3/text-to-video',
          },
          aspect_ratio: {
            type: 'string',
            description: 'Aspect ratio: 16:9, 9:16, or 1:1',
            default: '16:9',
          },
          image_urls: {
            type: 'array',
            items: { type: 'string' },
            description: 'Input image URLs for image-to-video models',
          },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
          filename: {
            type: 'string',
            description: 'Output filename (saved to kie/assets/raw/). Auto-generated if omitted.',
          },
          model_options: {
            type: 'object',
            description: 'Model-specific options (duration, resolution, mode, etc.)',
          },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_music',
      description: `Generate music using Suno via kie.ai. Supports V5.5 (custom style), V5 (best quality), V4.5+, V4.5, V4. Up to 8 minutes. Great for game music stems, ambient tracks, and jingles. Polls until done and downloads to kie/assets/raw/.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          prompt: {
            type: 'string',
            description: 'Music description (e.g. "upbeat Celtic fantasy adventure, flute and drums, heroic")',
          },
          model: {
            type: 'string',
            enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'],
            default: 'V5',
            description: 'Suno model. V5_5=custom style, V5=best quality. Default: V5',
          },
          instrumental: {
            type: 'boolean',
            default: true,
            description: 'No vocals when true (recommended for game music)',
          },
          style: {
            type: 'string',
            description: 'Style tags (e.g. "Celtic, orchestral, upbeat, fantasy, game music")',
          },
          title: { type: 'string', description: 'Track title (optional)' },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_sfx',
      description: `Generate a sound effect from text via Suno V5 (kie.ai removed the ElevenLabs sound-effect model). Great for game sounds: UI clicks, magic spells, item pickups, explosions. For loop/BPM/key control use generate_sounds instead. Downloads to kie/assets/raw/.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          text: {
            type: 'string',
            description: 'Sound description (e.g. "magical sparkle chime, fairy-like, short 0.5s")',
          },
          duration_seconds: {
            type: 'number',
            description: 'Target duration hint, folded into the prompt (Suno has no hard duration control).',
          },
          prompt_influence: {
            type: 'number',
            description: 'Deprecated — ignored (no Suno equivalent). Kept for backward compatibility.',
          },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['text'],
      },
    },
    {
      name: 'generate_gemini_tts',
      description: `NEW — Google Gemini native TTS via kie.ai: style-directed speech from natural-language direction, 30 named voices, up to 2 speakers, inline tone tags like [whispers]/[laughs] (flash model). ~4.2 credits per MINUTE of audio — cheaper than all ElevenLabs tiers. Simple mode: pass text (+ optional voice_name). Dialogue mode: pass speakers + dialogue_turns. model=flash is most expressive (keep expected audio <60s — quality degrades on long takes); model=pro is more stable for multi-minute narration. Downloads to kie/assets/raw/.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600 },
          model: { type: 'string', enum: ['flash', 'flash-3.8', 'flash-lite', 'pro'], default: 'flash', description: 'flash = Gemini 3.1 Flash TTS (most expressive, 200+ inline tags, best <60s; ~4.2 cr/min). flash-3.8 = Gemini 3.8 Flash TTS (NEW Sept 2026, same inputs, ~1.9 cr/min, ~40% cheaper per clip in live tests). flash-lite = Gemini 3.8 Flash Lite TTS (NEW, cheapest at ~1.3 cr/min; draft/bulk narration). pro = Gemini 2.5 Pro TTS (more stable long-form, ~4.2 cr/min). 3.8 prices are kie limited-time pricing until 2026-12-31.' },
          text: { type: 'string', description: 'Simple mode: the text to speak (single speaker). Inline tone tags like [whispers] work on flash. Ignored if dialogue_turns is set.' },
          voice_name: { type: 'string', enum: ['Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe', 'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore', 'Laomedeia', 'Leda', 'Orus', 'Puck', 'Pulcherrima', 'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi'], description: 'Simple mode voice (default Zephyr)' },
          speakers: { type: 'array', description: 'Dialogue mode: 1-2 speakers as [{speaker_id: "Speaker 1", voice_name, audio_profile?, accent?, style?, pace?}]. accent: Neutral|American (Gen)|American (Valley)|American (South)|British (RP)|British (Brixton)|Transatlantic|Australian. style: Vocal Smile|Newscaster|Whisper|Empathetic|Promo/Hype|Deadpan. pace: Natural|Rapid Fire|The Drift|Staccato.' },
          dialogue_turns: { type: 'array', description: 'Dialogue mode: [{speaker_id, text}] in order; text ≤10000 chars, may contain tone tags' },
          scene: { type: 'string', description: 'Scene description, e.g. "A quiet, warm room with a fireplace crackling softly."' },
          sample_context: { type: 'string', description: 'Overall tone/direction, e.g. "Audiobook style narration. Tone is gentle and inviting."' },
          temperature: { type: 'number', minimum: 0, maximum: 2, description: 'Sampling temperature (default 1)' },
          filename: { type: 'string', description: 'Output filename (default gemini-tts-<ts>.wav)' },
          download_dir: { type: 'string', description: 'Absolute directory to save into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
        },
      },
    },
    {
      name: 'generate_tts',
      description: `Generate speech from text using ElevenLabs via kie.ai. Supports Turbo 2.5 (fast) and Multilingual V2 (high quality). Downloads to kie/assets/raw/.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          text: { type: 'string', description: 'Text to synthesize into speech' },
          voice_id: {
            type: 'string',
            description: 'Voice name (e.g. "Bella", "Viking Bjorn", "Aria") or kie voice ID. kie.ai only accepts its curated ~67-voice set — arbitrary ElevenLabs voice IDs are rejected. An unknown value returns the full catalog. Optional — defaults to James.',
          },
          model: {
            type: 'string',
            enum: ['turbo-2-5', 'multilingual-v2'],
            default: 'turbo-2-5',
            description: 'turbo-2-5=fast, multilingual-v2=high quality with language support',
          },
          speed: {
            type: 'number',
            description: 'Speech speed (0.7–1.2). Only for multilingual-v2.',
          },
          language_code: {
            type: 'string',
            description: 'Language code for multilingual-v2 (e.g. "en", "es", "fr", "ja")',
          },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['text'],
      },
    },
    {
      name: 'generate_dialogue',
      description: `Generate multi-speaker dialogue using ElevenLabs Text-to-Dialogue V3 via kie.ai. Great for conversations between characters. Downloads to kie/assets/raw/.`,
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          dialogue: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'Line of dialogue' },
                voice: { type: 'string', description: 'Voice name (e.g. "Bella") or kie voice ID for this speaker — kie.ai only accepts its curated voice set; unknown values return the full catalog' },
              },
              required: ['text', 'voice'],
            },
            description: 'Array of dialogue lines with voice assignments',
          },
          stability: {
            type: 'number',
            enum: [0, 0.5, 1],
            description: 'Voice stability — kie accepts exactly 0 (creative), 0.5 (natural), or 1 (robust)',
          },
          language_code: { type: 'string', description: 'Language code (e.g. "en")' },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['dialogue'],
      },
    },
    {
      name: 'audio_isolation',
      description: `Isolate vocals or audio from background noise using ElevenLabs via kie.ai. Input an audio URL, get clean isolated audio back.`,
      inputSchema: {
        type: 'object',
        properties: {
          audio_url: { type: 'string', description: 'Audio URL to process (max 10MB)' },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['audio_url'],
      },
    },
    // ── New Suno Tools ──
    {
      name: 'extend_music',
      description: 'Extend/continue an existing Suno track from a specific point. Requires audioId from a previous generate_music task.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          audioId: { type: 'string', description: 'Audio ID from a previous Suno generation (from sunoData)' },
          prompt: { type: 'string', description: 'LYRICS for the extended section (Suno sings this text). Give real lyric lines; a short instruction like "add an outro" is rejected as malformed lyrics (error 531, refunded).' },
          style: { type: 'string', description: 'Style tags for the extension' },
          title: { type: 'string' },
          continueAt: { type: 'number', description: 'Timestamp in seconds to continue from' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          defaultParamFlag: { type: 'boolean', default: false, description: 'Use default params from original track' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['audioId', 'prompt'],
      },
    },
    {
      name: 'cover_audio',
      description: 'Create an AI cover from uploaded audio — custom vocals, style, and instrumentation via Suno.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          uploadUrl: { type: 'string', description: 'URL of audio to cover' },
          prompt: { type: 'string', description: 'Description of desired cover style' },
          customMode: { type: 'boolean', default: false },
          instrumental: { type: 'boolean', default: false },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          style: { type: 'string' },
          title: { type: 'string' },
          negativeTags: { type: 'string', description: 'Tags to avoid in the cover' },
          vocalGender: { type: 'string', description: 'Vocal gender preference' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['uploadUrl'],
      },
    },
    {
      name: 'add_instrumental',
      description: 'Add instrumental backing to uploaded vocal audio via Suno.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          uploadUrl: { type: 'string', description: 'URL of vocal audio' },
          title: { type: 'string' },
          tags: { type: 'string', description: 'Style tags for the instrumental' },
          negativeTags: { type: 'string' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['uploadUrl'],
      },
    },
    {
      name: 'add_vocals',
      description: 'Add AI vocals to uploaded instrumental audio via Suno.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          prompt: { type: 'string', description: 'Lyrics or vocal description' },
          uploadUrl: { type: 'string', description: 'URL of instrumental audio' },
          title: { type: 'string' },
          style: { type: 'string' },
          negativeTags: { type: 'string' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['prompt', 'uploadUrl'],
      },
    },
    {
      name: 'replace_section',
      description: 'Replace a time range in a Suno track with new AI-generated content.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Task ID of the original Suno generation' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
          prompt: { type: 'string', description: 'Prompt for the replacement section' },
          infillStartS: { type: 'number', description: 'Start time in seconds' },
          infillEndS: { type: 'number', description: 'End time in seconds' },
          tags: { type: 'string' },
          title: { type: 'string' },
          negativeTags: { type: 'string' },
          fullLyrics: { type: 'string', description: 'Full lyrics for context' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId', 'audioId', 'prompt', 'infillStartS', 'infillEndS'],
      },
    },
    {
      name: 'generate_lyrics',
      description: 'Generate song lyrics from a prompt using Suno AI (max 200 characters). Returns text, no file download.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt for lyrics generation (max 200 chars)' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'convert_to_wav',
      description: 'Convert a Suno track to lossless WAV format. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Task ID of the Suno generation' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId', 'audioId'],
      },
    },
    {
      name: 'separate_vocals',
      description: 'Separate vocals from instrumentals, or split into individual stems. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Task ID of the Suno generation' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
          type: { type: 'string', enum: ['separate_vocal', 'split_stem', 'split_stem_advanced'], default: 'separate_vocal', description: 'split_stem_advanced = NEW finer multi-stem split (market API). separate_vocal=vocals+instrumental, split_stem=individual instruments' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId', 'audioId'],
      },
    },
    {
      name: 'generate_midi',
      description: 'Export a Suno track to MIDI notation. Downloads .mid file to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Task ID of the Suno generation' },
          audioId: { type: 'string', description: 'Audio ID from sunoData (optional)' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'create_music_video',
      description: 'Generate an MP4 music video visualization from a Suno track. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Task ID of the Suno generation' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
          author: { type: 'string', description: 'Author name for video credits' },
          domainName: { type: 'string', description: 'Domain name for video branding' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId', 'audioId'],
      },
    },
    {
      name: 'generate_sounds',
      description: 'Generate loopable sound effects with BPM, key, and loop control via Suno. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (defaults: image 600, video 900, audio 300, speech 300). Ignored when wait=false.' },
          prompt: { type: 'string', description: 'Sound description (e.g. "ambient rain on a tin roof, soft thunder")' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          soundLoop: { type: 'boolean', default: false, description: 'Whether the sound should loop seamlessly' },
          soundTempo: { type: 'number', description: 'BPM for the sound' },
          soundKey: { type: 'string', description: 'Musical key (e.g. "C", "Am")' },
          grabLyrics: { type: 'boolean', default: false },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_speech',
      description: 'NEW (Nov 2026) — Suno Speech: expressive spoken audio (tone, rhythm, emotion, optional background music). NOT fixed-voice TTS — there is no voice list; you describe the delivery. 12 credits per request. TWO MODES: (1) Simple — pass prompt only (a scene description, ≤3000 chars) and the model writes the script. (2) Advanced — pass script (the exact words, ≤5000 chars) plus optional tone, variety, vocal_gender, background_music. Do not mix prompt with the Advanced fields. For a specific named voice use generate_gemini_tts instead. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Simple mode: one-line scene description, e.g. "A calm bedtime story intro about a fox" (1-3000 chars). The model writes the words.' },
          script: { type: 'string', description: 'Advanced mode: the exact text to speak (1-5000 chars)' },
          tone: { type: 'string', description: 'Advanced: delivery direction, e.g. "Warm, calm female narrator, slightly smiling" (≤1000 chars)' },
          variety: { type: 'number', minimum: 0, maximum: 4, description: 'Advanced: integer 0-4 — how much the delivery varies' },
          vocal_gender: { type: 'string', enum: ['f', 'm'], description: 'Advanced: voice gender' },
          background_music: { type: 'boolean', description: 'Advanced: add background music' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds. Ignored when wait=false.' },
        },
      },
    },
    {
      name: 'generate_persona',
      description: 'NEW — Create a Suno Persona (reusable music character) from an existing Suno track. Requires taskId from V3.6+ generation.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Task ID from a previous Suno generation (V3.6+)' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
          name: { type: 'string', description: 'Persona name' },
          description: { type: 'string', description: 'Detailed Persona description (musical style, personality)' },
          vocalStart: { type: 'number', default: 0, description: 'Start time in seconds for vocal analysis' },
          vocalEnd: { type: 'number', default: 30, description: 'End time in seconds (10-30s segment)' },
          style: { type: 'string', description: 'Music style tag (e.g. "Electronic Pop")' },
        },
        required: ['taskId', 'audioId', 'name', 'description'],
      },
    },
    {
      name: 'generate_mashup',
      description: 'NEW — Mashup up to 2 Suno tracks into one new track. Provide audioIds from previous generations.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          taskId: { type: 'string', description: 'Source task ID' },
          audioIds: { type: 'array', items: { type: 'string' }, description: 'Up to 2 audio IDs to mashup' },
          prompt: { type: 'string', description: 'Optional prompt for mashup direction' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['audioIds'],
      },
    },
    {
      name: 'boost_style',
      description: 'NEW — Convert concise style input (e.g. "Pop, Mysterious") into enhanced style description for music generation.',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Concise style description to enhance' },
        },
        required: ['content'],
      },
    },
    {
      name: 'prepare_voice_clone',
      description: 'EXPERIMENTAL (#20) — STEP 1 of Suno custom-voice cloning (FREE). Submit a clean vocal sample; polls to `wait_validating`, after which kie sends a verification phrase to your KIE_CALLBACK_URL for the voice owner to read aloud (then use create_voice_clone). ⚠️ Only clone a voice you OWN or have explicit permission to use. The completion step is not verified end-to-end and needs a real callback URL.',
      inputSchema: {
        type: 'object',
        properties: {
          voice_url: { type: 'string', description: 'Public URL of a clean vocal sample (the voice to clone). Must be reachable by kie servers.' },
          vocal_start_s: { type: 'number', default: 0, description: 'Start of the vocal segment, seconds' },
          vocal_end_s: { type: 'number', default: 10, description: 'End of the vocal segment, seconds' },
          language: { type: 'string', default: 'en', description: 'Language of the vocal (e.g. "en")' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return the task_id immediately.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600 },
        },
        required: ['voice_url'],
      },
    },
    {
      name: 'create_voice_clone',
      description: 'EXPERIMENTAL (#20) — STEP 2 — after the voice owner records the verification phrase from prepare_voice_clone, submit that recording to finish the voice. On success returns a voiceId usable in generate_music. Unverified end-to-end.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'task_id from prepare_voice_clone (must be at wait_validating)' },
          verify_url: { type: 'string', description: 'Public URL of the voice owner\'s recording of the verification phrase' },
          voice_name: { type: 'string', description: 'Name for the custom voice' },
          description: { type: 'string', description: 'Optional description' },
          style: { type: 'string', description: 'Optional style hint, e.g. "Pop, Female Vocal"' },
          singer_skill_level: { type: 'string', enum: ['beginner', 'intermediate', 'professional'], description: 'Optional' },
          wait: { type: 'boolean', default: true },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600 },
        },
        required: ['task_id', 'verify_url', 'voice_name'],
      },
    },
    {
      name: 'regenerate_voice_clone',
      description: 'EXPERIMENTAL (#20) — retry a failed/incomplete custom-voice task by its task_id.',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string', description: 'Voice task_id to retry' } },
        required: ['task_id'],
      },
    },
    {
      name: 'get_timestamped_lyrics',
      description: 'NEW — Get word-level timestamped lyrics from a Suno track. Useful for karaoke, captioning, or sync.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Suno task ID' },
          audioId: { type: 'string', description: 'Audio ID from sunoData' },
        },
        required: ['taskId', 'audioId'],
      },
    },
    {
      name: 'generate_cover_art',
      description: 'NEW — Generate album cover art image for an existing Suno music track. One call per taskId only.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Suno task ID from a previous music generation' },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'create_omni_voice',
      description: 'NEW — Create a reusable voice character for Gemini Omni video generation. Returns kieAudioId for use in generate_video audio_ids.',
      inputSchema: {
        type: 'object',
        properties: {
          audio_id: {
            type: 'string',
            enum: [
              'achernar', 'achird', 'algenib', 'algieba', 'alnilam', 'aoede', 'autonoe',
              'callirrhoe', 'charon', 'despina', 'enceladus', 'erinome', 'fenrir',
              'gacrux', 'iapetus', 'kore', 'laomedeia', 'leda', 'orus', 'puck',
              'pulcherrima', 'rasalgethi', 'sadachbia', 'sadaltager', 'schedar',
              'sulafat', 'umbriel', 'vindemiatrix', 'zephyr', 'zubenelgenubi',
            ],
            description: 'Preset base voice (30 options). The created voice inherits this preset and is customized by voice_description.',
          },
          name: { type: 'string', maxLength: 210, description: 'Voice character name (max 210 chars)' },
          voice_description: { type: 'string', maxLength: 20000, description: 'Detailed voice characteristics: timbre, style, rate, emotion (max 20000 chars)' },
          example_dialogue: { type: 'string', maxLength: 120, description: 'Sample dialogue (max 120 chars), e.g. "Hello, I am Adam"' },
        },
        required: ['audio_id', 'name'],
      },
    },
    {
      name: 'create_omni_character',
      description: 'NEW — Create a reusable visual character for Gemini Omni video generation. Combines image + optional voice. Returns characterId.',
      inputSchema: {
        type: 'object',
        properties: {
          descriptions: { type: 'string', description: 'Character appearance, identity, style, clothing, personality' },
          image_urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1, description: 'Exactly 1 image URL (≤20MB)' },
          audio_ids: { type: 'array', items: { type: 'string' }, maxItems: 3, description: 'Optional voice IDs from create_omni_voice' },
          character_name: { type: 'string', description: 'Character name' },
        },
        required: ['descriptions', 'image_urls'],
      },
    },
    {
      name: 'upload_extend_audio',
      description: 'NEW — Extend uploaded audio (NOT a Suno track) with new AI-generated content. For Suno tracks, use extend_music instead.',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result. Recommended for long generations to avoid client-side watchdog timeouts.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds (default: audio 300). Ignored when wait=false.' },
          uploadUrl: { type: 'string', description: 'URL of the audio file to extend' },
          prompt: { type: 'string', description: 'LYRICS for the extended section (sung as written); omit and set instrumental=true for an instrumental extension.' },
          continueAt: { type: 'number', description: 'REQUIRED in practice: second where the extension starts (> 0 and < the upload\'s length). kie fails every request without it.' },
          model: { type: 'string', enum: ['V4', 'V4_5', 'V4_5PLUS', 'V4_5ALL', 'V5', 'V5_5', 'V6', 'V6_MINI', 'V6_WILD'], default: 'V5' },
          style: { type: 'string', description: 'Style tags for the extension' },
          title: { type: 'string' },
          instrumental: { type: 'boolean', default: false },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['uploadUrl', 'continueAt'],
      },
    },
    {
      name: 'speech_to_text',
      description: 'Transcribe (or translate) audio or video speech to text. Default provider: NVIDIA Nemotron 3.5 Transcribe (NEW Nov 2026) — 0.3 credits per MINUTE of audio, up to 60 min / 200 MB, MP3/WAV/M4A/FLAC/OGG/WEBM/MP4/MOV, spoken language auto-detected, 32 languages. timestamps=true adds word timings + speaker labels (saved as a JSON file); target_language translates (to/from English). provider="elevenlabs" uses ElevenLabs Scribe (paused while it fails upstream).',
      inputSchema: {
        type: 'object',
        properties: {
          audio_url: { type: 'string', description: 'Public URL of the audio (or a video with sound). Upload local files with upload_file first.' },
          provider: { type: 'string', enum: ['nemotron', 'elevenlabs'], default: 'nemotron' },
          timestamps: { type: 'boolean', default: false, description: 'Nemotron: word-level timings + speaker labels (diarization). Cannot be combined with target_language' },
          target_language: { type: 'string', enum: ['en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'it', 'ru', 'nl', 'pl', 'cs', 'sk', 'hi', 'bg', 'hr', 'da', 'et', 'fi', 'hu', 'lv', 'lt', 'ro', 'sl', 'sv', 'th', 'uk', 'ar', 'el', 'he', 'mt'], description: 'Nemotron: translate instead of transcribe. Non-English speech → "en", or English speech → another language' },
          language_code: { type: 'string', description: 'ElevenLabs only: language code (auto-detected if omitted)' },
          tag_audio_events: { type: 'boolean', default: false, description: 'ElevenLabs only: tag laughter, music, etc.' },
          diarize: { type: 'boolean', default: false, description: 'ElevenLabs only: identify speakers (Nemotron does this with timestamps=true)' },
          download_dir: { type: 'string', description: 'Absolute directory for the timestamps JSON (defaults to kie/assets/raw/)' },
        },
        required: ['audio_url'],
      },
    },
    // ── File Upload ──
    {
      name: 'upload_file',
      description: 'Upload a file to kie.ai and get a public URL back. Image files are named by their REAL format (magic bytes), so a JPEG saved as .png is uploaded as .jpg — kie serves files with a Content-Type taken from the name, and Veo I2V rejects a mismatch. Use this to upload local images/audio/video before passing them to generation tools (image-to-image, image-to-video, reference/ingredient inputs). PREFER file_path for local files. Files expire after 3 days (kie temp storage).',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to a local file on the machine running this MCP server (the normal case for stdio setups). The server reads and streams the bytes itself — reliable at any size, unlike base64_data. PREFERRED for local files.' },
          file_url: { type: 'string', description: 'URL of file to upload — must be PUBLICLY reachable by kie.ai servers (no localhost/private IPs, no auth-gated or expired links). For local files use file_path' },
          base64_data: { type: 'string', description: 'Base64-encoded file data — raw base64 or a full data: URI. Whitespace and base64url are normalized and the data:<mime>;base64, prefix is stripped automatically (its MIME infers the extension if file_name is omitted). WARNING: payloads above ~10-12K chars (observed ceiling ~11.7K, #68) are silently truncated in transit as a tool argument — use file_path for local files; base64_data is a fallback for remote/HTTP-mode callers with small payloads.' },
          upload_path: { type: 'string', description: 'Storage directory (e.g. "images", "audio", "video")', default: 'uploads' },
          file_name: { type: 'string', description: 'Custom filename (optional)' },
        },
      },
    },
    // ── Veo Extend & Upscale ──
    {
      name: 'profile_brief',
      description: 'Get a vertical playbook before generating: the intake questions a professional in that domain would ask, model routing per deliverable with live costs, per-model prompt formulas, and multi-tool workflows. Call with no args to list available profiles. Covers image, video, and audio verticals (architecture, game assets, advertising, product photography, film, brand, web product, editorial, short-form social video, audio branding). Call this FIRST when the user\'s request belongs to a known vertical — then ask the user only the unanswered intake questions, conversationally.',
      inputSchema: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile id (omit to list profiles, or pass only `request` to auto-infer)' },
          request: { type: 'string', description: 'The user\'s request verbatim — used to auto-infer the profile and echoed into the brief so intake can be filtered' },
        },
      },
    },
    {
      name: 'seedream_layer_decompose',
      description: 'Split ANY image into independent layers with Seedream (billed per OUTPUT layer incl. base). tier="pro" (default): Seedream 5.0 Pro, 7 cr @1K, 14 @2K, so a 3-layer split ≈ 21 cr. tier="flash": 3.24 cr/layer at any size, so ≈ 10 cr. tier="5.5" (NEW Nov 2026): Seedream 5.5, 3.6 cr/layer @1K/1.5K, 6.3 @2K or auto, + 1.44 cr for the input — with max_images to cap the layer count and optional text recognition. tier="nb3" (NEW Dec 2026): Nano Banana 3 Layer Decomposition, 4 / 6 / 9 / 18 cr per layer at 1K / 2K / 4K / 8K, 3-6 layers incl. the background (pin with num_layers or describe each with layer_prompts). Works on any public image URL (upload local files with upload_file first). Describe which elements become layers in the prompt, optionally bounding them with <bbox>x1 y1 x2 y2</bbox> tags. Downloads every layer image to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          image_url: { type: 'string', description: 'Public URL of the source image (singular — one image per call)' },
          prompt: { type: 'string', description: 'Which elements to separate into layers, e.g. "Separate the title text <bbox>179 58 809 197</bbox> and the parrot <bbox>330 274 641 991</bbox> into independent layers"' },
          tier: { type: 'string', enum: ['pro', 'flash', '5.5', 'nb3'], default: 'pro', description: 'nb3 = Nano Banana 3 (NEW: 4 / 6 / 9 / 18 cr/layer at size 1K / 2K / 4K / 8K, auto = 1K; 3-6 layers incl. background; prompt optional ≤ 2000 chars; PNG/JPEG input; supports num_layers, layer_prompts, aspect_ratio; always PNG output). pro = Seedream 5.0 Pro (7 cr/layer @1K, 14 @2K; prompt required). flash = Seedream 5.0 Flash (3.24 cr/layer at any size; prompt optional — but WITHOUT a prompt it splits out every element: a poster gave 12 layers = 38.9 cr. Name the elements you want to cap the layer count). 5.5 = Seedream 5.5 (NEW: 3.6 cr/layer @1K/1.5K, 6.3 @2K/auto, + 1.44 cr input image; prompt optional, ≤2000 chars; supports max_images and text_recognition).' },
          size: { type: 'string', default: 'auto', description: 'auto, 1K, 1.5K or 2K (tier "nb3": 1K, 2K, 4K or 8K; auto = 1K). Pro: 7 cr/layer at 1K/1.5K, 14 at 2K. Flash: 3.24 at any size. 5.5: 3.6 at 1K/1.5K, 6.3 at 2K — and auto is billed at the 2K rate.' },
          max_images: { type: 'number', minimum: 2, maximum: 100, description: 'tier "5.5" only: maximum output images INCLUDING the base (2-100, kie default 30). The cheapest way to cap the bill.' },
          text_recognition: { type: 'boolean', description: 'tier "5.5" only: recognize text in the layers (default false)' },
          num_layers: { type: 'number', minimum: 3, maximum: 6, description: 'tier "nb3" only: total layers INCLUDING the background (3-6). Omit for auto. Billing follows the layers actually returned' },
          layer_prompts: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 6, description: 'tier "nb3" only: one description per layer, 3-6 items — the first is the background, then one per element layer (each ≤ 500 chars)' },
          aspect_ratio: { type: 'string', enum: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'], description: 'tier "nb3" only: aspect ratio of each layer (default auto = follows the source)' },
          output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png', description: 'png recommended for transparency' },
          filename: { type: 'string', description: 'Base output filename; layers get -2, -3... suffixes' },
          download_dir: { type: 'string', description: 'Absolute directory to save into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
        },
        required: ['image_url'],
      },
    },
    {
      name: 'upscale_image',
      description: 'NEW (Nov 2026) — Kie Image Upscale: enlarge ANY image 2x / 4x / 8x (or 1x = same-size enhance: denoise + sharpen) keeping the aspect ratio. Detail is restored generatively; text regions get a fidelity pass so lettering is not rewritten. Billed by OUTPUT pixels: 1.5 cr up to 4.19 MP (~2048²), 4 cr up to 16.78 MP (~4096²), 12 cr up to 67.11 MP (~8192²). Input: public URL, JPG/PNG/WEBP/GIF (first frame), ≤20 MB. Output must stay ≤67 MP and ≤16,384 px per side — kie rejects larger requests at submit with a 422 (no charge), so lower upscale_factor. Upload local files with upload_file first. NEW (Dec 2026): model="nano-banana-3" upscales to a fixed target resolution instead — 2K / 4K / 8K for 6 / 9 / 18 cr per image (PNG/JPEG input ≤ 50 MB, ≤ 8192×8192 total pixels, aspect 1:8-8:1).',
      inputSchema: {
        type: 'object',
        properties: {
          image_url: { type: 'string', description: 'Public URL of the source image' },
          model: { type: 'string', enum: ['kie', 'nano-banana-3'], default: 'kie', description: 'kie = Kie Image Upscale (upscale_factor, billed by output pixels); nano-banana-3 = Nano Banana 3 Upscale (resolution 2K/4K/8K, 6/9/18 cr)' },
          resolution: { type: 'string', enum: ['2K', '4K', '8K'], default: '2K', description: 'nano-banana-3 only: target resolution. 8K works best from a 2K+ source' },
          output_format: { type: 'string', enum: ['auto', 'jpeg', 'png', 'webp'], default: 'auto', description: 'nano-banana-3 only (auto = JPEG). Kie Image Upscale always returns PNG' },
          upscale_factor: { type: 'string', enum: ['1', '2', '4', '8'], default: '2', description: 'model kie only: multiplies width AND height. 1 = enhance at the same size' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds. Ignored when wait=false.' },
        },
        required: ['image_url'],
      },
    },
    {
      name: 'upscale_video',
      description: 'NEW (Nov 2026) — Kie Video Upscale: upscale ANY video (not just Veo output) to 1080P / 2K / 4K, keeping aspect ratio, frame rate, frame count and audio. resolution is an output box: the source is fitted into it without cropping (a larger source is scaled down and enhanced). 1.5 / 3 / 6 cr per second of input for 1080P / 2K / 4K. Input: public URL, MP4/MOV/MKV, ≤50 MB, ≤60 s (checked after download, so an over-limit video fails the task). Output is MP4 (H.264 + AAC). Upload local files with upload_file first.',
      inputSchema: {
        type: 'object',
        properties: {
          video_url: { type: 'string', description: 'Public URL of the source video (≤50 MB, ≤60 s)' },
          resolution: { type: 'string', enum: ['1080P', '2K', '4K'], default: '2K', description: 'Output box: 1920×1080 / 2560×1440 / 3840×2160 (or the portrait equivalents). 1.5 / 3 / 6 cr per second' },
          video_seconds: { type: 'number', description: 'Length of the source video in seconds — only used for the cost estimate (estimate_only / max_credits)' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds. Ignored when wait=false.' },
        },
        required: ['video_url'],
      },
    },
    {
      name: 'moderate_content',
      description: 'NEW (Nov 2026) — KIE NSFW Moderation: check a TEXT (e.g. a prompt before generating), ONE IMAGE (e.g. a result before publishing), or both together, and get a pass / block verdict for sexual content. 0.15 credits per check (text + image together count once); failed checks are free. scene: "social" (default) blocks nudity and explicit content but usually allows suggestive; "strict" blocks anything above none; "adult" allows adult content. Sexual content involving minors is blocked in every scene. Act on the verdict only; scores and levels are for display and may shift as kie updates its rules. Also lists other harmful categories (violence, weapons) for reference; they do not change the verdict. For a video, check sampled frames (~1 per second) and treat any block as a block.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to review, any language, up to 12,000 characters' },
          image_url: { type: 'string', description: 'Public URL of ONE image (JPG/PNG/WEBP/GIF first frame, ≤20 MB, ≤50 MP). Upload local files with upload_file first' },
          scene: { type: 'string', enum: ['social', 'strict', 'adult'], default: 'social', description: 'Moderation level' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id — then poll with check_task.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds. Ignored when wait=false.' },
        },
      },
    },
    {
      name: 'nano_banana_segment',
      description: 'NEW (Dec 2026) — Nano Banana 3 Segment: cut objects out of ANY image as transparent PNGs. Name 1-6 objects (one PNG each, in order) and/or pass a marked copy of the image with the target in a red box or circle. Billed per OUTPUT image: 4 / 6 / 9 / 18 cr at 1K / 2K / 4K / 8K (2 objects at 1K = 8 cr). placement "original" keeps each object where it was on a transparent canvas (overlay-ready); "centered" crops tight and redraws a cleaner version. Input: public PNG/JPEG URL ≤ 50 MB (upload local files with upload_file first). Downloads every cutout to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          image_url: { type: 'string', description: 'Public URL of the source image (PNG or JPEG)' },
          objects: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 6, description: 'Objects to cut out, one item per object (1-6 items, each ≤ 200 chars). Several of a kind in one image → describe them in one item ("the two pine trees on the left")' },
          marked_image_url: { type: 'string', description: 'Optional: a copy of the image (same size) with the target marked by a red box or circle. Used alone it returns one cutout; with objects, the items describe the marked objects' },
          placement: { type: 'string', enum: ['original', 'centered'], default: 'original' },
          resolution: { type: 'string', enum: ['1K', '2K', '4K', '8K'], default: '1K', description: '4 / 6 / 9 / 18 cr per output image' },
          prompt: { type: 'string', description: 'Optional extra instructions (≤ 500 chars), e.g. "exclude the reflection in the water"' },
          filename: { type: 'string', description: 'Base output filename; further cutouts get -2, -3... suffixes' },
          download_dir: { type: 'string', description: 'Absolute directory to save into (created if missing). Defaults to the server\'s kie/assets/raw/.' },
          wait: { type: 'boolean', default: true, description: 'Set false to submit and return immediately with the task_id (async mode) — then poll with check_task and fetch with download_result.' },
          max_wait_seconds: { type: 'number', minimum: 30, maximum: 3600, description: 'Override the blocking-mode polling budget in seconds. Ignored when wait=false.' },
        },
        required: ['image_url'],
      },
    },
    {
      name: 'grok_segment_map',
      description: 'FREE (0 credits). Segment a Grok Imagine Image 2.0 generation into NAMED regions for targeted editing. Returns each region\'s index, semantic name (e.g. "red apple", "wooden table"), and mask PNG URL. Workflow: generate_image model="grok-imagine-image-2-0/text-to-image" → grok_segment_map (this, free) → grok_image_edit with the mask_indexs you want changed. Only works on task_ids from a Grok Image 2.0 generation.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID from a completed generate_image call with model grok-imagine-image-2-0/text-to-image' },
        },
        required: ['task_id'],
      },
    },
    {
      name: 'grok_image_edit',
      description: 'Edit an image with Grok Imagine Image 2.0 (4 credits). TWO MODES: (1) Region mode — pass task_id (a prior Grok 2.0 generation) + mask_indexs from grok_segment_map (run it first, free, pick regions by NAME): only those regions change. (2) Whole-image mode (NEW Aug 2026) — pass image_urls (ANY uploaded/external image, e.g. from upload_file) + aspect_ratio + prompt: instruction-based edit of the full image, no segmentation. Returns a new full image; result task_ids chain back into segment/edit for iterative refinement. Downloads to kie/assets/raw/.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Region mode: source task ID — a Grok Image 2.0 generation (or a previous grok_image_edit result). Mutually exclusive with image_urls.' },
          prompt: { type: 'string', description: 'Region mode: what the masked region(s) should become plus what to preserve. Whole-image mode: the edit instruction for the full image.' },
          mask_indexs: { type: 'array', items: { type: 'number' }, description: 'Region mode only: region indices from grok_segment_map (e.g. [1] or [0, 2]). Field name matches kie\'s API spelling.' },
          image_urls: { type: 'array', items: { type: 'string' }, maxItems: 5, description: 'Whole-image mode: 1-5 public URL(s) of the image(s) to edit — any image, not just Grok generations (upload local files with upload_file first). Mutually exclusive with task_id.' },
          aspect_ratio: { type: 'string', enum: ['auto', '1:1', '2:3', '3:2', '16:9', '9:16'], description: 'Whole-image mode: required output aspect ratio (auto keeps the input\'s shape).' },
          filename: { type: 'string', description: 'Output filename. Auto-generated if omitted.' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'veo_extend',
      description: 'Extend an existing Veo 3.1 video with additional content. Requires taskId from a previous Veo generation.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID from original Veo generation' },
          prompt: { type: 'string', description: 'Description of what happens in the extension' },
          model: { type: 'string', enum: ['fast', 'quality', 'lite'], default: 'fast' },
          seeds: { type: 'number', description: 'Random seed (10000-99999) for variation control' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['task_id', 'prompt'],
      },
    },
    {
      name: 'veo_upscale_1080p',
      description: 'Upscale a Veo 3.1 video to 1080p resolution. Requires taskId from a completed Veo generation.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID from completed Veo generation' },
          index: { type: 'number', default: 0, description: 'Video index if multiple outputs' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['task_id'],
      },
    },
    {
      name: 'veo_upscale_4k',
      description: 'Upscale a Veo 3.1 video to 4K resolution. Takes 5-10 minutes. Requires taskId from completed Veo generation.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID from completed Veo generation' },
          index: { type: 'number', default: 0, description: 'Video index if multiple outputs' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['task_id'],
      },
    },
    // ── Runway Extend ──
    {
      name: 'runway_extend',
      description: 'Extend an existing Runway Aleph video with continuation content.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID from original Runway generation' },
          prompt: { type: 'string', description: 'Description of what happens in the extension' },
          quality: { type: 'string', enum: ['720p', '1080p'], default: '720p' },
          filename: { type: 'string' },
          download_dir: { type: 'string', description: 'Absolute directory to save the file(s) into (created if missing). Defaults to the server\'s kie/assets/raw/. Must be absolute — the MCP server\'s working directory is not the caller\'s.' },
        },
        required: ['task_id', 'prompt'],
      },
    },
  ],
});

const handleCallTool = (request) => downloadNotes.run([], async () => {
  const res = await handleCallToolInner(request);
  const notes = downloadNotes.getStore();
  if (notes.length && res?.content?.[0]?.type === 'text') res.content[0].text += `\n\n${notes.join('\n')}`;
  return res;
});
const handleCallToolInner = async (request) => {
  const { name, arguments: args } = request.params;

  const guarded = spendGuard(name, args);
  if (guarded) return guarded;

  const usesElevenLabs = name === 'speech_to_text' ? args?.provider === 'elevenlabs' : ELEVENLABS_TOOLS.has(name);
  if (usesElevenLabs && ELEVENLABS_PAUSED && process.env.KIE_ELEVENLABS_ENABLED !== '1') {
    return { content: [{ type: 'text', text: `⏸ ${name} is paused: ${ELEVENLABS_PAUSED}\n${ELEVENLABS_FALLBACK[name]}\n(Set KIE_ELEVENLABS_ENABLED=1 to try ElevenLabs anyway.)` }], isError: true };
  }

  try {
    switch (name) {
      case 'generate_image': {
        const { prompt, model: modelId = 'gpt4o', aspect_ratio = '2:3', image_urls, filename, model_options = {} } = args;

        const modelDef = MODEL_REGISTRY[modelId];
        if (!modelDef) {
          const available = Object.keys(MODEL_REGISTRY).join(', ');
          return { content: [{ type: 'text', text: `Unknown model "${modelId}". Available models:\n${available}` }] };
        }

        if (modelDef.requiresImage && (!image_urls || image_urls.length === 0)) {
          return { content: [{ type: 'text', text: `Model "${modelId}" requires image_urls (image-to-image model).` }] };
        }
        const validationError = validateModelOptions(modelDef, { aspect_ratio, prompt }, model_options, modelId);
        if (validationError) {
          return { content: [{ type: 'text', text: `Invalid input for "${modelId}": ${validationError}` }] };
        }

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const safeModelName = modelId.replace(/\//g, '-');
        const outFilename = sanitizeFilename(filename) || `${safeModelName}-${ts}.png`;
        let outPath = join(resolveOutputDir(args), outFilename);

        let taskId;

        if (modelDef.type === 'dedicated') {
          // GPT-4o and Flux Kontext have dedicated endpoints
          const body = modelDef.buildBody(prompt, aspect_ratio, image_urls, model_options);
          body.callBackUrl = undefined; // We poll instead
          const result = await kieRequest('POST', modelDef.endpoint, body);
          taskId = result.data?.taskId || result.taskId;
          if (!taskId) {
            return { content: [{ type: 'text', text: `Failed to create task — no taskId in response.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };
          }
        } else {
          // Market models use createTask — use apiModel if provided, else the registry key
          const input = modelDef.buildInput(prompt, aspect_ratio, image_urls, model_options);
          const body = { model: modelDef.apiModel || modelId, input };
          const result = await kieRequest('POST', '/api/v1/jobs/createTask', body);
          taskId = result.data?.taskId || result.taskId;
          if (!taskId) {
            return { content: [{ type: 'text', text: `Failed to create task — no taskId in response.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };
          }
        }

        const taskEntry = {
          taskId,
          model: modelId,
          prompt: prompt?.slice(0, 100) + ((prompt?.length || 0) > 100 ? '...' : ''),
          filename: outFilename,
          status: 'polling',
          createdAt: new Date().toISOString(),
        };
        trackTask(taskEntry);
        if (args.wait === false) return submitOnly(taskId, modelId, outFilename);

        // Poll until done — pass modelId so dedicated endpoints use their own polling URL
        const result = await pollTask(taskId, pollBudgetMs('image', args), modelId);
        const resultUrls = extractResultUrls(result);

        // OmniHuman human-identification returns a verdict, not a file:
        // resultJson = {"resultObject":{"subject_status":1}} (live-verified 2026-09-22).
        if (modelId === 'omnihuman-1-5/human-identification') {
          let status;
          try { const rj = typeof result.resultJson === 'string' ? JSON.parse(result.resultJson) : result.resultJson; status = rj?.resultObject?.subject_status; } catch { /* fall through */ }
          if (status !== undefined) {
            taskEntry.status = 'success'; appendTaskLog(taskEntry);
            const ok = status === 1 || status === true;
            return { content: [{ type: 'text', text: `${ok ? '✅ Usable subject detected' : '⚠️ No usable human/humanoid subject detected'} (subject_status=${status}).\n${ok ? 'Safe to use this image with omnihuman-1-5.' : 'Pick a clearer front-facing portrait before spending credits on omnihuman-1-5.'}\nCost: ${formatCost(modelId, result)}` }] };
          }
        }

        if (resultUrls.length === 0) {
          taskEntry.status = 'no_urls'; appendTaskLog(taskEntry);
          return {
            content: [{
              type: 'text',
              text: `Task ${taskId} completed but no result URLs found.\nRaw: ${JSON.stringify(result, null, 2)}`,
            }],
          };
        }

        // Download all results
        const downloadedFiles = [];
        for (let i = 0; i < resultUrls.length; i++) {
          let path = i === 0 ? outPath : join(resolveOutputDir(args), outFilename.replace(/\.png$/, `-${i + 1}.png`));
          path = await downloadToFile(resultUrls[i], path);
          downloadedFiles.push(path);
        }

        taskEntry.status = 'downloaded'; appendTaskLog(taskEntry);
        taskEntry.resultUrls = resultUrls;

        return {
          content: [{
            type: 'text',
            text: [
              `✅ Image generated successfully!`,
              `Model: ${modelDef.name} (${modelId})`,
              `Task ID: ${taskId}`,
              `Cost time: ${result.costTime ? result.costTime / 1000 + 's' : 'N/A'}`,
              `Cost: ${formatCost(modelId, result)}`,
              ``,
              `Downloaded ${downloadedFiles.length} file(s):`,
              ...downloadedFiles.map((f) => `  → ${f}`),
              ``,
              // Result URLs are needed for i2i chaining (pass as the next call's
              // image_urls) and are NOT pattern-stable — never reconstruct them (#66).
              `Result URL(s) — use these for image-to-image chaining (temporary, ~24h; not pattern-stable, never guess them):`,
              ...resultUrls.map((u) => `  → ${u}`),
              ``,
              `Use the Read tool to preview the image, then \`/art-asset process\` to crop and integrate.`,
            ].join('\n'),
          }],
        };
      }

      case 'list_models': {
        const { filter, verbose } = args;

        // Split multi-word queries — every word must match somewhere in id/name/caps/description/research
        const matchesFilter = (id, m, f) => {
          const words = f.split(/\s+/).filter(Boolean);
          const parts = [
            id, m.name, m.description || '', m.category || '',
            ...(m.capabilities || []),
          ];
          // Include research fields if present
          if (m.research) {
            parts.push(m.research.verdict || '');
            parts.push(...(m.research.bestFor || []));
            parts.push(...(m.research.weaknesses || []));
            parts.push(...(m.research.communityInsights || []));
            parts.push(m.research.costEfficiency || '');
          }
          const searchText = parts.join(' ').toLowerCase();
          return words.every(w => searchText.includes(w));
        };

        const formatEntries = (entries, isVideo = false) => entries.map(([id, m]) => {
          let line = `**${m.name}** — \`${id}\``;
          if (m.paused) line += ' ⏸ [PAUSED upstream — do not use]';
          if (isVideo) line += ' [video]';
          if (m.requiresImage) line += ' [requires image]';
          const costPerUnit = PRICING[id] || PRICING[m.apiModel];
          if (costPerUnit) {
            line += isVideo ? ` | ~${costPerUnit} cr/s` : ` | ~${costPerUnit} cr`;
          }
          if (m.capabilities?.length) line += `  [${m.capabilities.join(', ')}]`;
          if (m.description) line += `\n  ${m.description}`;
          if (m.aspectRatios?.length) line += `\n  Aspect ratios: ${m.aspectRatios.join(', ')}`;
          // Show research verdict (always if available, full details if verbose)
          if (m.research?.verdict) {
            line += `\n  Research: ${m.research.verdict}`;
            if (m.research.bestFor?.length) line += `\n  Best for: ${m.research.bestFor.join(', ')}`;
            if (verbose) {
              if (m.research.weaknesses?.length) line += `\n  Weaknesses: ${m.research.weaknesses.join('; ')}`;
              if (m.research.promptTechniques?.length) line += `\n  Prompt tips:\n${m.research.promptTechniques.map(t => `    - ${t}`).join('\n')}`;
              if (m.research.communityInsights?.length) line += `\n  Community insights:\n${m.research.communityInsights.map(t => `    - ${t}`).join('\n')}`;
              if (m.research.costEfficiency) line += `\n  Cost efficiency: ${m.research.costEfficiency}`;
              if (m.research.comparedTo) {
                const comps = Object.entries(m.research.comparedTo).map(([k, v]) => `    vs ${k}: ${v}`);
                line += `\n  Comparisons:\n${comps.join('\n')}`;
              }
            }
          }
          if (verbose && m.options) {
            const optLines = Object.entries(m.options).map(([k, v]) => {
              let desc = `    ${k}`;
              if (v.type) desc += ` (${v.type})`;
              if (v.enum) desc += ` — values: ${v.enum.join(', ')}`;
              if (v.default !== undefined) desc += ` — default: ${v.default}`;
              if (v.min !== undefined) desc += ` — range: ${v.min}-${v.max}`;
              if (v.description) desc += ` — ${v.description}`;
              return desc;
            });
            line += '\n  Options:\n' + optLines.join('\n');
          } else if (m.options) {
            line += `\n  Options: ${Object.keys(m.options).join(', ')}`;
          }
          return line;
        });

        const formatAudioEntries = (entries) => entries.map(([id, m]) => {
          let line = `**${m.name}** — \`${id}\``;
          const cost = PRICING[m.pricingKey];
          if (cost) line += ` | ~${cost} cr`;
          if (m.capabilities?.length) line += `  [${m.capabilities.join(', ')}]`;
          if (m.description) line += `\n  ${m.description}`;
          if (m.research?.verdict) {
            line += `\n  Research: ${m.research.verdict}`;
            if (m.research.bestFor?.length) line += `\n  Best for: ${m.research.bestFor.join(', ')}`;
          }
          return line;
        });

        let imageEntries = Object.entries(MODEL_REGISTRY);
        let videoEntries = Object.entries(VIDEO_MODEL_REGISTRY);
        let audioEntries = Object.entries(AUDIO_TOOLS_REGISTRY);

        if (filter) {
          const f = filter.toLowerCase();
          imageEntries = imageEntries.filter(([id, m]) => matchesFilter(id, m, f));
          videoEntries = videoEntries.filter(([id, m]) => matchesFilter(id, m, f));
          audioEntries = audioEntries.filter(([id, m]) => matchesFilter(id, m, f));
        }

        if (imageEntries.length === 0 && videoEntries.length === 0 && audioEntries.length === 0) {
          return { content: [{ type: 'text', text: `No models matching "${filter}". Try: gpt, flux, seedream, imagen, nano, grok, ideogram, qwen, veo, kling, wan, hailuo, seedance, runway, suno, elevenlabs, music, speech, sfx, photorealistic, reasoning, cinematic, lip-sync, upscale` }] };
        }

        const sections = [];
        if (imageEntries.length > 0) sections.push(`## Image Models (${imageEntries.length})\n\n` + formatEntries(imageEntries).join('\n\n'));
        if (videoEntries.length > 0) sections.push(`## Video Models (${videoEntries.length})\n\n` + formatEntries(videoEntries, true).join('\n\n'));
        if (audioEntries.length > 0) sections.push(`## Audio Tools (${audioEntries.length})\n\n` + formatAudioEntries(audioEntries).join('\n\n'));

        return { content: [{ type: 'text', text: sections.join('\n\n---\n\n') }] };
      }

      case 'check_task': {
        const { source, data } = await fetchTaskRecord(args.task_id);
        const state = normalizeTaskState(data);
        if (state === 'success') recordTaskCredits(args.task_id, data);
        return {
          content: [{
            type: 'text',
            text: [
              `Task: ${data.taskId || args.task_id}`,
              `State: ${state}${data.status ? ` (${data.status})` : ''}`,
              `Source: ${source}`,
              `Progress: ${data.progress || 0}%`,
              `Model: ${data.model || 'N/A'}`,
              `Cost time: ${data.costTime ? data.costTime / 1000 + 's' : 'N/A'}`,
              typeof data.creditsConsumed === 'number' ? `Cost: ${data.creditsConsumed} credits (~$${(data.creditsConsumed * 0.005).toFixed(3)}) [actual]` : '',
              data.failMsg || data.errorMessage ? `Error: ${data.failMsg || data.errorMessage}` : '',
              data.voiceId ? `Voice ID: ${data.voiceId} (use in generate_music)` : '',
              data.status === 'wait_validating' ? `Next: the voice owner records the verification phrase (sent to your KIE_CALLBACK_URL), then call create_voice_clone with verify_url.` : '',
              data.resultJson ? `Result: ${JSON.stringify(data.resultJson)}` : '',
              state === 'success' && !data.voiceId ? `Retrieve with: download_result task_id=${args.task_id}` : '',
            ].filter(Boolean).join('\n'),
          }],
        };
      }

      case 'list_tasks': {
        const limit = args.limit || 10;
        const recent = taskHistory.slice(-limit);
        if (recent.length === 0) return { content: [{ type: 'text', text: 'No tasks this session.' }] };
        const lines = recent.map((t, i) =>
          `${i + 1}. [${t.status}] ${t.model} — ${t.prompt}\n   ID: ${t.taskId}\n   File: ${t.filename}`
        );
        return { content: [{ type: 'text', text: lines.join('\n\n') }] };
      }

      case 'check_credits': {
        const result = await kieRequest('GET', '/api/v1/chat/credit');
        return { content: [{ type: 'text', text: `Account credits: ${JSON.stringify(result.data ?? result)}` }] };
      }

      case 'spend_report': {
        const days = Number(args.days) > 0 ? Number(args.days) : 7;
        const groupBy = args.group_by === 'day' ? 'day' : 'model';
        const since = Date.now() - days * 86400000;
        let refreshed = 0;
        if (args.refresh !== false) {
          const missing = taskHistory.filter((e) => typeof e.credits !== 'number' && !['failed', 'timeout'].includes(e.status)
            && Date.parse(e.createdAt || '') >= since && e.taskId).slice(-40);
          for (const e of missing) {
            try {
              let { data } = await fetchTaskRecord(e.taskId);
              // Market-API Suno tasks are also visible on the legacy record endpoint
              // (found first) but only the market record carries creditsConsumed.
              if (typeof data?.creditsConsumed !== 'number') data = (await kieRequest('GET', `/api/v1/jobs/recordInfo?taskId=${e.taskId}`)).data;
              if (typeof data?.creditsConsumed === 'number') { recordTaskCredits(e.taskId, data); refreshed++; }
            } catch { /* expired or legacy record — keep the estimate */ }
          }
        }
        const { rows, totals } = summarizeSpend(taskHistory, { days, groupBy });
        if (!rows.length && !totals.failed) return { content: [{ type: 'text', text: `No tasks in the last ${days} day(s) in ${TASK_LOG_PATH}.` }] };
        const f = (n) => (Math.round(n * 100) / 100).toString();
        const lines = rows.map((r) => `  ${r.key.padEnd(groupBy === 'day' ? 10 : 42)} ${String(r.tasks).padStart(4)} task(s)  ${f(r.actual + r.estimated).padStart(8)} cr${r.estimated ? ` (${f(r.estimated)} est.)` : ''}${r.unpriced ? ` +${r.unpriced} unpriced` : ''}`);
        let balance = '';
        try { const b = await kieRequest('GET', '/api/v1/chat/credit'); balance = `\nCurrent balance: ${b.data ?? '?'} credits`; } catch { /* optional */ }
        const total = totals.actual + totals.estimated;
        return { content: [{ type: 'text', text: [
          `💳 Spend, last ${days} day(s), by ${groupBy}: ${f(total)} credits (~$${(total * 0.005).toFixed(2)})`,
          `   actual ${f(totals.actual)} cr · estimated ${f(totals.estimated)} cr · ${totals.tasks} task(s)${totals.unpriced ? ` · ${totals.unpriced} unpriced` : ''}${totals.failed ? ` · ${totals.failed} failed/timed-out (usually refunded, not counted)` : ''}${refreshed ? ` · looked up ${refreshed} charge(s) from kie` : ''}`,
          ``,
          ...lines,
          balance,
          `\nScope: tasks run by this MCP server from ${PROJECT_ROOT} — not other tools/projects on the same kie account.`,
        ].join('\n') }] };
      }

      case 'download_result': {
        const { source, data, entry } = await fetchTaskRecord(args.task_id);
        // Suno-family results: sunoData tracks (possibly nested under response)
        if (source === 'suno') {
          if (data.status !== 'SUCCESS' && data.status !== 'FIRST_SUCCESS') {
            return { content: [{ type: 'text', text: `Task is "${data.status}", not yet downloadable.` }] };
          }
          const sunoData = data.sunoData || data.response?.sunoData;
          if (!sunoData?.length) return { content: [{ type: 'text', text: `Suno task ${args.task_id} succeeded but has no tracks.` }] };
          const outName = sanitizeFilename(args.filename) || entry?.filename || `download-${args.task_id.slice(0, 8)}.mp3`;
          const files = await downloadSunoTracks(sunoData, outName, 'mp3', resolveOutputDir(args));
          return { content: [{ type: 'text', text: `Downloaded ${files.length} track(s):\n${files.map((f) => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
        }
        const state = normalizeTaskState(data);
        if (state !== 'success') {
          return { content: [{ type: 'text', text: `Task is "${state}", not yet downloadable.` }] };
        }
        const urls = extractResultUrls(data);
        if (urls.length === 0) {
          return { content: [{ type: 'text', text: `No result URLs for task ${args.task_id}` }] };
        }
        // Specialized Suno records (wav/mp4/midi/vocal-removal) can yield multiple
        // files (e.g. vocal stems) — download them all with non-colliding names (#53).
        if (source === 'suno-record') {
          const outName = sanitizeFilename(args.filename) || entry?.filename || `download-${args.task_id.slice(0, 8)}.mp3`;
          const ext = outName.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] || 'mp3';
          const files = await downloadUrlList(urls, outName, ext, resolveOutputDir(args));
          if (entry) { entry.status = 'success'; appendTaskLog(entry); }
          return { content: [{ type: 'text', text: `Downloaded ${files.length} file(s):\n${files.map((f) => `  → ${f}`).join('\n')}` }] };
        }
        // Prefer the filename recorded when the task was created (right extension)
        const outName = sanitizeFilename(args.filename) || entry?.filename || `download-${args.task_id.slice(0, 8)}.png`;
        let outPath = join(resolveOutputDir(args), outName);
        outPath = await downloadToFile(urls[0], outPath);
        if (entry) { entry.status = 'success'; appendTaskLog(entry); }
        return { content: [{ type: 'text', text: `Downloaded to: ${outPath}\nResult URL: ${urls[0]} (temporary; not pattern-stable — reuse verbatim for chaining)` }] };
      }

      case 'list_raw_assets': {
        try {
          const files = readdirSync(RAW_DIR).filter((f) => !f.startsWith('.'));
          if (files.length === 0) return { content: [{ type: 'text', text: 'No files in kie/assets/raw/' }] };
          const details = files.map((f) => {
            const s = statSync(join(RAW_DIR, f));
            return `  ${f} (${(s.size / 1024).toFixed(0)}KB, ${s.mtime.toISOString().slice(0, 19)})`;
          });
          return { content: [{ type: 'text', text: `Files in kie/assets/raw/:\n${details.join('\n')}` }] };
        } catch {
          return { content: [{ type: 'text', text: 'Raw directory is empty or missing.' }] };
        }
      }

      case 'generate_video': {
        const { prompt, model: modelId = 'veo-3/text-to-video', aspect_ratio = '16:9', image_urls, filename, model_options = {} } = args;

        const modelDef = VIDEO_MODEL_REGISTRY[modelId];
        if (!modelDef) {
          const available = Object.keys(VIDEO_MODEL_REGISTRY).join(', ');
          return { content: [{ type: 'text', text: `Unknown video model "${modelId}". Available:\n${available}` }] };
        }
        if (modelDef.paused) {
          return { content: [{ type: 'text', text: `⏸ ${modelDef.name} (${modelId}) is currently unavailable: ${modelDef.paused}. Pick an alternative with list_models — e.g. veo-3 (cinematic + audio), kling-3/video (multi-shot 4K), seedance-2 (creative control), wan/flash (cheapest).` }], isError: true };
        }
        if (modelDef.requiresImage && (!image_urls || image_urls.length === 0)) {
          return { content: [{ type: 'text', text: `Model "${modelId}" requires image_urls.` }] };
        }
        // Veo I2V rejects an image whose served Content-Type disagrees with its
        // bytes (e.g. a JPEG uploaded as .png) — and reports it as "unable to
        // generate audio", which sends callers rewriting prompts. Catch it here.
        if (modelId.startsWith('veo-') && Array.isArray(image_urls) && image_urls.length) {
          for (const url of image_urls) {
            const chk = await checkImageUrlType(url);
            if (!chk.ok) {
              return { content: [{ type: 'text', text: `Image ${url} is served as ${chk.served} but its bytes are ${chk.actual}. Veo image-to-video rejects this mismatch (it fails with a misleading "unable to generate audio" error). Re-upload the file with upload_file, which now names it by its real format, then retry with the new URL. Other I2V models (Kling, Grok Imagine) tolerate the mismatch.` }], isError: true };
            }
          }
        }
        // Coerce duration to the type this model's option spec declares (issue
        // #28) — kie is silently type-strict per model (5 fails where "5" works
        // and vice versa), and callers can't be expected to track which is which.
        if (model_options.duration !== undefined && model_options.duration !== null) {
          const durRes = coerceDuration(modelDef.options?.duration, model_options.duration);
          if (durRes.error) return { content: [{ type: 'text', text: `Invalid input for "${modelId}": ${durRes.error}` }] };
          model_options.duration = durRes.value;
        }
        const validationError = validateModelOptions(modelDef, { aspect_ratio, prompt }, model_options, modelId);
        if (validationError) {
          return { content: [{ type: 'text', text: `Invalid input for "${modelId}": ${validationError}` }] };
        }

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const safeModelName = modelId.replace(/\//g, '-');
        const outFilename = sanitizeFilename(filename) || `${safeModelName}-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);

        let taskId;

        if (modelDef.type === 'dedicated') {
          // Dedicated endpoint models (Veo, Runway) have their own generate URL
          const body = modelDef.buildBody(prompt, aspect_ratio, image_urls, model_options);
          const result = await kieRequest('POST', modelDef.endpoint, body);
          taskId = result.data?.taskId || result.taskId;
        } else {
          // Market models use the generic createTask endpoint with the API model name
          const input = modelDef.buildInput(prompt, aspect_ratio, image_urls, model_options);
          const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: modelDef.apiModel, input });
          taskId = result.data?.taskId || result.taskId;
        }

        if (!taskId) return { content: [{ type: 'text', text: `Failed to create video task — no taskId returned.\nCheck model "${modelId}" is valid.` }] };

        trackTask({ taskId, model: modelId, prompt: prompt?.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, modelId, outFilename);

        // Use dedicated poll endpoint if available, otherwise generic market polling
        const pollEndpoint = modelDef.pollEndpoint || null;
        const pollResult = await pollTask(taskId, pollBudgetMs('video', args), pollEndpoint ? modelId : null);
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Task ${taskId} done but no result URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };

        outPath = await downloadToFile(resultUrls[0], outPath);
        return {
          content: [{
            type: 'text',
            text: [`✅ Video generated!`, `Model: ${modelDef.name}`, `Task ID: ${taskId}`, `Cost: ${formatCost(modelId, pollResult, parseInt(model_options.duration) || 8)}`, ``, `Downloaded to: ${outPath}`, `Result URL: ${resultUrls[0]} (temporary, ~24h; not pattern-stable — never reconstruct, reuse verbatim)`].join('\n'),
          }],
        };
      }

      case 'generate_music': {
        const { prompt, model = 'V5', instrumental = true, style, title, filename } = args;

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `music-${ts}.mp3`;

        const body = { prompt, model, customMode: false, instrumental };
        if (style) body.style = style;
        if (title) body.title = title;

        const result = await sunoCreate('/api/v1/generate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start music generation — no taskId returned.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: `suno-${model}`, prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, `suno-${model}`, outFilename);

        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData;
        if (!sunoData || sunoData.length === 0) return { content: [{ type: 'text', text: `Music task ${taskId} completed but no tracks returned.` }] };

        const downloadedFiles = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));

        return {
          content: [{
            type: 'text',
            text: [
              `✅ Music generated (Suno ${model})!`,
              `Task ID: ${taskId}`,
              `Tracks: ${downloadedFiles.length}`,
              ...downloadedFiles.map((f) => `  → ${f.file}${f.title ? ` — "${f.title}"` : ''}${f.duration ? ` (${f.duration}s)` : ''}${f.id ? ` [audioId: ${f.id}]` : ''}`),
              ``,
              `Use download_result or copy directly from kie/assets/raw/`,
            ].join('\n'),
          }],
        };
      }

      case 'generate_sfx': {
        // kie.ai removed elevenlabs/sound-effect-v2 (createTask still accepts the
        // slug but every generation fails server-side with code 500, and the docs
        // page is gone) — route through Suno's sound generator instead.
        const { text, duration_seconds, filename } = args;

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `sfx-${ts}.mp3`;

        // Suno has no duration parameter — fold the target length into the prompt
        const prompt = duration_seconds !== undefined
          ? `${text}, about ${Math.max(0.5, duration_seconds)} seconds long`
          : text;

        const result = await sunoCreate('/api/v1/generate/sounds', { prompt, model: 'V5' });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start SFX generation — no taskId returned.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: 'suno/sounds', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/sounds', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData || [];
        if (!sunoData.length) return { content: [{ type: 'text', text: `SFX task ${taskId} done but no results.` }] };

        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ SFX generated (via Suno V5)!\nText: "${text}"\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'generate_gemini_tts': {
        const { model: gModel = 'flash', text, voice_name, speakers, dialogue_turns, scene, sample_context, temperature, filename } = args;
        const apiModel = {
          pro: 'google/gemini-2-5-pro-tts',
          'flash-3.8': 'google/gemini-3-8-flash-tts',
          'flash-lite': 'google/gemini-3-8-flash-lite-tts',
        }[gModel] || 'google/gemini-3-1-flash-tts';
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `gemini-tts-${ts}.wav`;
        let outPath = join(resolveOutputDir(args), outFilename);

        // Simple mode (text) builds a single-speaker request; dialogue mode passes through.
        let spk = speakers, turns = dialogue_turns;
        if (!turns?.length) {
          if (!text) return { content: [{ type: 'text', text: 'Provide either `text` (simple mode) or `speakers` + `dialogue_turns` (dialogue mode).' }], isError: true };
          spk = spk?.length ? spk : [{ speaker_id: 'Speaker 1', voice_name: voice_name || 'Zephyr' }];
          turns = [{ speaker_id: spk[0].speaker_id || 'Speaker 1', text }];
        }
        // kie requires speaker ids literally of the form "Speaker N" (a 422 otherwise).
        const badId = [...(spk || []), ...(turns || [])].map((x) => x?.speaker_id).find((id) => id !== undefined && !/^Speaker \d+$/.test(id));
        if (badId) return { content: [{ type: 'text', text: `speaker_id "${badId}" is not allowed — kie requires "Speaker 1", "Speaker 2". Put character names in the speaker's audio_profile or the text instead.` }], isError: true };
        if (spk.length > 2) return { content: [{ type: 'text', text: 'Gemini TTS supports at most 2 speakers per request (upstream hard limit).' }], isError: true };
        const input = { speakers: spk, dialogue_turns: turns };
        if (scene) input.scene = scene;
        if (sample_context) input.sample_context = sample_context;
        if (temperature !== undefined) input.temperature = temperature;

        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: apiModel, input });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start Gemini TTS — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: apiModel, prompt: (turns[0]?.text || '').slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, apiModel, outFilename);

        const pollResult = await pollTask(taskId, pollBudgetMs('speech', args));
        const urls = extractResultUrls(pollResult);
        if (urls.length === 0) return { content: [{ type: 'text', text: `Gemini TTS task ${taskId} done but no URLs found.\n${JSON.stringify(pollResult).slice(0, 500)}` }] };
        outPath = await downloadToFile(urls[0], outPath);
        return { content: [{ type: 'text', text: [`✅ Gemini TTS generated!`, `Model: ${apiModel}`, `Task ID: ${taskId}`, `Cost: ${formatCost(apiModel, pollResult)}`, ``, `Downloaded to: ${outPath}`].join('\n') }] };
      }

      case 'generate_tts': {
        const { text, voice_id, model: ttsModel = 'turbo-2-5', speed, language_code, filename } = args;

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `tts-${ts}.mp3`;
        let outPath = join(resolveOutputDir(args), outFilename);

        const apiModel = ttsModel === 'multilingual-v2' ? 'elevenlabs/text-to-speech-multilingual-v2' : 'elevenlabs/text-to-speech-turbo-2-5';
        // kie.ai requires a voice (422 "voiceId cannot be empty" without one) despite docs claiming a server-side default
        const input = { text, voice: resolveVoice(voice_id), output_format: 'mp3_44100_128' };
        if (speed !== undefined && ttsModel === 'multilingual-v2') input.speed = speed;
        if (language_code && ttsModel === 'multilingual-v2') input.language_code = language_code;

        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: apiModel, input });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start TTS generation — no taskId returned.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: apiModel, prompt: text.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, apiModel, outFilename);
        const pollResult = await pollTask(taskId, pollBudgetMs('speech', args));
        const urls = extractResultUrls(pollResult);
        if (urls.length === 0) return { content: [{ type: 'text', text: `TTS task ${taskId} done but no URLs found.` }] };

        outPath = await downloadToFile(urls[0], outPath);
        return { content: [{ type: 'text', text: `✅ TTS generated!\nModel: ${apiModel}\nText: "${text.slice(0, 80)}"\nDownloaded to: ${outPath}` }] };
      }

      case 'generate_dialogue': {
        const { dialogue, stability, language_code, filename } = args;

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `dialogue-${ts}.mp3`;
        let outPath = join(resolveOutputDir(args), outFilename);

        // Validate every segment's voice client-side (issue #26). Accept the
        // `voice_id` alias — agents copy the param name from generate_tts, and
        // the old code silently fell back to the default voice for those
        // segments, collapsing multi-speaker dialogue onto one voice.
        const resolvedDialogue = dialogue.map((line, i) => {
          const v = line.voice ?? line.voice_id;
          if (!v) {
            const catalog = ELEVENLABS_VOICES.map((x) => `${x.name}${x.vibe ? ` — ${x.vibe}` : ''} (${x.id})`).join('\n');
            throw new Error(`dialogue[${i}] has no voice. Every line needs a "voice" (name like "Bella" or kie voice ID) so speakers are distinguishable. Allowed voices:\n${catalog}`);
          }
          const { voice_id: _alias, ...rest } = line;
          return { ...rest, voice: resolveVoice(v) };  // resolveVoice throws with the catalog on unknown values
        });
        const input = { dialogue: resolvedDialogue };
        if (stability !== undefined) {
          // kie's dialogue endpoint accepts exactly 0 / 0.5 / 1 and otherwise
          // returns a bare "422: refer to the documentation" — catch it here.
          if (![0, 0.5, 1].includes(stability)) {
            return { content: [{ type: 'text', text: `Invalid stability ${stability} — kie.ai's text-to-dialogue-v3 accepts exactly 0 (creative), 0.5 (natural), or 1 (robust).` }], isError: true };
          }
          input.stability = stability;
        }
        if (language_code) input.language_code = language_code;

        let result;
        try {
          result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'elevenlabs/text-to-dialogue-v3', input });
        } catch (err) {
          // kie's dialogue 422s carry no detail ("refer to the documentation") —
          // append the endpoint's actual constraints so callers can self-correct.
          if (err.kieCode === 422) {
            err.message += `\nDialogue endpoint constraints: dialogue = array of { text, voice } (voice from the curated catalog — names or IDs, see generate_tts errors for the list); stability one of 0 / 0.5 / 1; language_code optional ISO code. Total text is billed at ~14 credits per 1000 characters.`;
          }
          throw err;
        }
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start dialogue generation.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: 'elevenlabs/text-to-dialogue-v3', prompt: dialogue[0]?.text?.slice(0, 80) || 'dialogue', filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'elevenlabs/text-to-dialogue-v3', outFilename);
        const pollResult = await pollTask(taskId, pollBudgetMs('speech', args));
        const urls = extractResultUrls(pollResult);
        if (urls.length === 0) return { content: [{ type: 'text', text: `Dialogue task ${taskId} done but no URLs found.` }] };

        outPath = await downloadToFile(urls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Dialogue generated!\nSpeakers: ${dialogue.length} lines\nDownloaded to: ${outPath}` }] };
      }

      case 'audio_isolation': {
        const { audio_url, filename } = args;

        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `isolated-${ts}.mp3`;
        let outPath = join(resolveOutputDir(args), outFilename);

        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'elevenlabs/audio-isolation', input: { audio_url } });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start audio isolation.\nAPI response: ${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: 'elevenlabs/audio-isolation', prompt: audio_url.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        const pollResult = await pollTask(taskId, pollBudgetMs('speech', args));
        const urls = extractResultUrls(pollResult);
        if (urls.length === 0) return { content: [{ type: 'text', text: `Audio isolation task ${taskId} done but no URLs found.` }] };

        outPath = await downloadToFile(urls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Audio isolated!\nDownloaded to: ${outPath}` }] };
      }

      // ── New Suno Tools ──

      case 'extend_music': {
        const { audioId, prompt, style, title, continueAt, model, defaultParamFlag, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `extend-${ts}.mp3`;
        const body = { audioId, prompt };
        if (style) body.style = style;
        if (title) body.title = title;
        if (continueAt !== undefined) body.continueAt = continueAt;
        if (model) body.model = model;
        if (defaultParamFlag !== undefined) body.defaultParamFlag = defaultParamFlag;
        const result = await sunoCreate('/api/v1/generate/extend', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/extend', prompt: prompt?.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/extend', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData;
        if (!sunoData?.length) return { content: [{ type: 'text', text: `Extend task ${taskId} completed but no tracks.` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Music extended!\nTask ID: ${taskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'cover_audio': {
        const { uploadUrl, prompt, customMode, instrumental, model, style, title, negativeTags, vocalGender, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `cover-${ts}.mp3`;
        const body = { uploadUrl };
        if (prompt) body.prompt = prompt;
        if (customMode !== undefined) body.customMode = customMode;
        if (instrumental !== undefined) body.instrumental = instrumental;
        if (model) body.model = model;
        if (style) body.style = style;
        if (title) body.title = title;
        if (negativeTags) body.negativeTags = negativeTags;
        if (vocalGender) body.vocalGender = vocalGender;
        const result = await sunoCreate('/api/v1/generate/upload-cover', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/cover', prompt: (prompt || uploadUrl).slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/cover', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData;
        if (!sunoData?.length) return { content: [{ type: 'text', text: `Cover task ${taskId} completed but no tracks.` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Audio cover created!\nTask ID: ${taskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'add_instrumental': {
        const { uploadUrl, title, tags, negativeTags, model, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `instrumental-${ts}.mp3`;
        const body = { uploadUrl };
        if (title) body.title = title;
        if (tags) body.tags = tags;
        if (negativeTags) body.negativeTags = negativeTags;
        if (model) body.model = model;
        const result = await sunoCreate('/api/v1/generate/add-instrumental', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/add-instrumental', prompt: uploadUrl.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/add-instrumental', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const files = await downloadSunoTracks(pollResult.sunoData || [], outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Instrumental added!\nTask ID: ${taskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'add_vocals': {
        const { prompt, uploadUrl, title, style, negativeTags, model, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `vocals-${ts}.mp3`;
        const body = { prompt, uploadUrl };
        if (title) body.title = title;
        if (style) body.style = style;
        if (negativeTags) body.negativeTags = negativeTags;
        if (model) body.model = model;
        const result = await sunoCreate('/api/v1/generate/add-vocals', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/add-vocals', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/add-vocals', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const files = await downloadSunoTracks(pollResult.sunoData || [], outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Vocals added!\nTask ID: ${taskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'replace_section': {
        const { taskId: origTaskId, audioId, prompt, infillStartS, infillEndS, tags, title, negativeTags, fullLyrics, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `replace-${ts}.mp3`;
        if (SUNO_MARKET && !fullLyrics) {
          return { content: [{ type: 'text', text: 'replace_section needs fullLyrics: the COMPLETE song lyrics with the replaced section already edited in (required by kie\'s Suno API since Oct 2026). Section must be 10-480 s long.' }], isError: true };
        }
        const body = { taskId: origTaskId, audioId, prompt, infillStartS, infillEndS };
        if (tags) body.tags = tags;
        if (title) body.title = title;
        if (negativeTags) body.negativeTags = negativeTags;
        if (fullLyrics) body.fullLyrics = fullLyrics;
        const result = await sunoCreate('/api/v1/generate/replace-section', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/replace-section', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/replace-section', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const files = await downloadSunoTracks(pollResult.sunoData || [], outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Section replaced!\nTask ID: ${taskId}\nRange: ${infillStartS}s-${infillEndS}s\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'generate_lyrics': {
        const { prompt } = args;
        const body = { prompt: prompt.slice(0, 200) };
        const result = await sunoCreate('/api/v1/lyrics', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/lyrics', prompt: prompt.slice(0, 80), status: 'polling', createdAt: new Date().toISOString() });
        // Legacy lyrics tasks live on /api/v1/lyrics/record-info (NOT /generate/record-info,
        // which never sees them — the old tool polled the wrong record and timed out).
        const pollResult = sunoMarketTasks.has(taskId)
          ? await pollSunoTask(taskId, pollBudgetMs('audio', args))
          : await pollLegacyLyrics(taskId, pollBudgetMs('audio', args));
        const lyrics = pollResult.sunoData?.[0]?.text || pollResult.text || JSON.stringify(pollResult);
        return { content: [{ type: 'text', text: `✅ Lyrics generated!\nTask ID: ${taskId}\n\n${lyrics}` }] };
      }

      case 'convert_to_wav': {
        const { taskId: origTaskId, audioId, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `wav-${ts}.wav`;
        let outPath = join(resolveOutputDir(args), outFilename);
        const body = { taskId: origTaskId, audioId };
        const result = await sunoCreate('/api/v1/wav/generate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/wav', prompt: `wav of ${audioId || origTaskId}`, filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/wav', outFilename);
        const wavRec = await pollSunoRecord(taskId, SUNO_RECORD_ENDPOINTS['suno/wav'], pollBudgetMs('audio', args));
        const wavUrls = extractResultUrls(wavRec);
        if (!wavUrls.length) return { content: [{ type: 'text', text: `WAV task ${taskId} done but no URL found.\n${JSON.stringify(wavRec)}` }] };
        outPath = await downloadToFile(wavUrls[0], outPath);
        return { content: [{ type: 'text', text: `✅ WAV converted!\nTask ID: ${taskId}\nDownloaded to: ${outPath}` }] };
      }

      case 'separate_vocals': {
        const { taskId: origTaskId, audioId, type: sepType = 'separate_vocal', filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `stems-${ts}.mp3`;
        const body = { taskId: origTaskId, audioId, type: sepType };
        const result = await sunoCreate('/api/v1/vocal-removal/generate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/vocal-removal', prompt: sepType, filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/vocal-removal', outFilename);
        const vrRec = await pollSunoRecord(taskId, SUNO_RECORD_ENDPOINTS['suno/vocal-removal'], pollBudgetMs('audio', args));
        const vrUrls = extractResultUrls(vrRec);
        if (!vrUrls.length) return { content: [{ type: 'text', text: `Separation task ${taskId} done but no results.\n${JSON.stringify(vrRec)}` }] };
        const files = await downloadUrlList(vrUrls, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Vocals separated (${sepType})!\nTask ID: ${taskId}\n${files.map(f => `  → ${f}`).join('\n')}` }] };
      }

      case 'generate_midi': {
        const { taskId: origTaskId, audioId, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `midi-${ts}.mid`;
        let outPath = join(resolveOutputDir(args), outFilename);
        const body = { taskId: origTaskId };
        if (audioId) body.audioId = audioId;
        const result = await sunoCreate('/api/v1/midi/generate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/midi', prompt: `midi of ${audioId || origTaskId}`, filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/midi', outFilename);
        const midiRec = await pollSunoRecord(taskId, SUNO_RECORD_ENDPOINTS['suno/midi'], pollBudgetMs('audio', args));
        const midiUrls = extractResultUrls(midiRec);
        if (!midiUrls.length) return { content: [{ type: 'text', text: `MIDI task ${taskId} done but no URL found.\n${JSON.stringify(midiRec)}` }] };
        outPath = await downloadToFile(midiUrls[0], outPath);
        return { content: [{ type: 'text', text: `✅ MIDI exported!\nTask ID: ${taskId}\nDownloaded to: ${outPath}` }] };
      }

      case 'create_music_video': {
        const { taskId: origTaskId, audioId, author, domainName, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `musicvideo-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);
        const body = { taskId: origTaskId, audioId };
        if (author) body.author = author;
        if (domainName) body.domainName = domainName;
        const result = await sunoCreate('/api/v1/mp4/generate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/mp4', prompt: `music video of ${audioId}`, filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/mp4', outFilename);
        const mp4Rec = await pollSunoRecord(taskId, SUNO_RECORD_ENDPOINTS['suno/mp4'], pollBudgetMs('audio', args));
        const mp4Urls = extractResultUrls(mp4Rec);
        if (!mp4Urls.length) return { content: [{ type: 'text', text: `Music video task ${taskId} done but no URL found.\n${JSON.stringify(mp4Rec)}` }] };
        outPath = await downloadToFile(mp4Urls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Music video created!\nTask ID: ${taskId}\nDownloaded to: ${outPath}` }] };
      }

      case 'generate_sounds': {
        const { prompt, model = 'V5', soundLoop, soundTempo, soundKey, grabLyrics, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `sound-${ts}.mp3`;
        const body = { prompt, model };
        if (soundLoop !== undefined) body.soundLoop = soundLoop;
        if (soundTempo !== undefined) body.soundTempo = soundTempo;
        if (soundKey) body.soundKey = soundKey;
        if (grabLyrics !== undefined) body.grabLyrics = grabLyrics;
        const result = await sunoCreate('/api/v1/generate/sounds', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/sounds', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/sounds', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData || [];
        if (!sunoData.length) return { content: [{ type: 'text', text: `Sounds task ${taskId} done but no results.` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Sound generated!\nTask ID: ${taskId}${soundLoop ? ' (loopable)' : ''}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      // Suno Speech (Nov 2026) — market-only endpoint; Simple and Advanced fields are mutually exclusive.
      case 'generate_speech': {
        const built = buildSpeechInput(args);
        if (built.error) return { content: [{ type: 'text', text: built.error }], isError: true };
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(args.filename) || `speech-${ts}.mp3`;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'ai-music-api/speech', input: built.input });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        sunoMarketTasks.add(taskId);
        trackTask({ taskId, model: 'suno/generate-speech', prompt: String(args.script || args.prompt).slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/generate-speech', outFilename);
        const pollResult = await pollSunoTask(taskId, pollBudgetMs('speech', args));
        const sunoData = pollResult.sunoData || [];
        if (!sunoData.length) return { content: [{ type: 'text', text: `Speech task ${taskId} done but no audio was returned.\n${JSON.stringify(pollResult, null, 2).slice(0, 1500)}` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Speech generated!\nTask ID: ${taskId}\nCost: ${formatCost('suno/generate-speech', pollResult)}\n${files.map(f => `  → ${f.file}`).join('\n')}` }] };
      }

      // ── New Suno Tools (April-May 2026) ──

      case 'generate_persona': {
        const { taskId, audioId, name: personaName, description: personaDesc, vocalStart, vocalEnd, style } = args;
        const body = { taskId, audioId, name: personaName, description: personaDesc };
        if (vocalStart !== undefined) body.vocalStart = vocalStart;
        if (vocalEnd !== undefined) body.vocalEnd = vocalEnd;
        if (style) body.style = style;
        const result = await sunoCreate('/api/v1/generate/generate-persona', body);
        // Market mode answers synchronously: data = { name, description, persona_id }
        if (result.data?.persona_id) {
          return { content: [{ type: 'text', text: `✅ Persona created!\nPersona ID: ${result.data.persona_id}\nName: ${result.data.name || personaName}\n\nUse this Persona ID in future generate_music calls (persona_id) to keep the same voice/style.` }] };
        }
        const newTaskId = result.data?.taskId || result.taskId;
        if (!newTaskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId: newTaskId, model: 'suno/persona', prompt: personaName, status: 'polling', createdAt: new Date().toISOString() });
        const pollResult = await pollSunoTask(newTaskId, pollBudgetMs('audio', args));
        const personaId = pollResult.personaId || pollResult.data?.personaId;
        return { content: [{ type: 'text', text: `✅ Persona created!\nTask ID: ${newTaskId}\nPersona ID: ${personaId || 'see result'}\nName: ${personaName}\n\nUse this Persona ID in future generate_music calls for character consistency.` }] };
      }

      case 'generate_mashup': {
        const { taskId, audioIds, prompt, model, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `mashup-${ts}.mp3`;
        const body = { audioIds };
        if (taskId) body.taskId = taskId;
        if (prompt) body.prompt = prompt;
        if (model) body.model = model;
        const result = await sunoCreate('/api/v1/generate/mashup', body);
        const newTaskId = result.data?.taskId || result.taskId;
        if (!newTaskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId: newTaskId, model: 'suno/mashup', prompt: prompt?.slice(0, 80) || 'mashup', filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(newTaskId, 'suno/mashup', outFilename);
        const pollResult = await pollSunoTask(newTaskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData || [];
        if (!sunoData.length) return { content: [{ type: 'text', text: `Mashup task ${newTaskId} done but no tracks.` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Mashup created!\nTask ID: ${newTaskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      // ── Suno Voice API — custom voice cloning (EXPERIMENTAL, #20) ──
      case 'prepare_voice_clone': {
        const { voice_url, vocal_start_s = 0, vocal_end_s = 10, language = 'en' } = args;
        const body = { voiceUrl: voice_url, vocalStartS: vocal_start_s, vocalEndS: vocal_end_s, language };
        const result = await sunoCreate('/api/v1/voice/validate', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'suno/voice-validate', prompt: `voice clone: ${voice_url.slice(0, 60)}`, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/voice-validate', null);
        const rec = await pollVoiceUntil(taskId, ['wait_validating', 'success'], pollBudgetMs('audio', args));
        return { content: [{ type: 'text', text: [
          `✅ Voice sample validated (task ${taskId}, status: ${rec.status}).`,
          rec.voiceId ? `Voice ID: ${rec.voiceId} — usable in generate_music.` : '',
          rec.status === 'wait_validating' ? `⏳ Next: kie sent a verification phrase to your KIE_CALLBACK_URL. The voice OWNER records themselves reading it, upload that recording, then call create_voice_clone task_id=${taskId} verify_url=<recording> voice_name=<name>.` : '',
          `⚠️ Only clone a voice you own or have explicit permission to use.`,
        ].filter(Boolean).join('\n') }] };
      }

      case 'create_voice_clone': {
        const { task_id, verify_url, voice_name, description, style, singer_skill_level } = args;
        const body = { taskId: task_id, verifyUrl: verify_url, voiceName: voice_name };
        if (description) body.description = description;
        if (style) body.style = style;
        if (singer_skill_level) body.singerSkillLevel = singer_skill_level;
        const result = await sunoCreate('/api/v1/voice/generate', body);
        const taskId = result.data?.taskId || result.taskId || task_id;
        trackTask({ taskId, model: 'suno/voice-generate', prompt: `voice: ${voice_name}`, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'suno/voice-generate', null);
        const rec = await pollVoiceUntil(taskId, ['success'], pollBudgetMs('audio', args));
        return { content: [{ type: 'text', text: [
          `✅ Custom voice created!`,
          `Voice ID: ${rec.voiceId || '(check_task for status)'} — use as the voice in generate_music.`,
          `Task ID: ${taskId}`,
        ].join('\n') }] };
      }

      case 'regenerate_voice_clone': {
        const { task_id } = args;
        const result = await sunoCreate('/api/v1/voice/regenerate', { taskId: task_id });
        const newTaskId = result.data?.taskId || result.taskId || task_id;
        trackTask({ taskId: newTaskId, model: 'suno/voice-regenerate', prompt: `regenerate voice ${task_id}`, status: 'polling', createdAt: new Date().toISOString() });
        return { content: [{ type: 'text', text: `✅ Voice regeneration started.\nTask ID: ${newTaskId}\nPoll with check_task; complete with create_voice_clone if it reaches wait_validating.` }] };
      }

      case 'boost_style': {
        const { content } = args;
        if (SUNO_MARKET) {
          const created = await sunoCreate('/api/v1/style/generate', { content });
          const tid = created.data?.taskId;
          if (!tid) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(created, null, 2)}` }], isError: true };
          const rec = await pollSunoMarket(tid, pollBudgetMs('audio', args));
          let boosted = '';
          try { boosted = JSON.parse(rec.resultJson || '{}').resultUrls?.[0] || ''; } catch { /* fall through */ }
          return { content: [{ type: 'text', text: `✅ Boosted style:\n${boosted || rec.resultJson}\nCost: ${formatCost('suno/boost-style', rec)}` }] };
        }
        const result = await kieRequest('POST', '/api/v1/style/generate', { content });
        return { content: [{ type: 'text', text: `✅ Boosted style:\n${JSON.stringify(result.data || result, null, 2)}` }] };
      }

      case 'get_timestamped_lyrics': {
        const { taskId, audioId } = args;
        // Market mode answers synchronously: data.data.alignedWords
        const result = SUNO_MARKET
          ? await kieRequest('POST', '/api/v1/jobs/createTask', { model: SUNO_MARKET_MODELS['/api/v1/generate/get-timestamped-lyrics'], input: { task_id: taskId, audio_id: audioId } })
          : await kieRequest('POST', '/api/v1/generate/get-timestamped-lyrics', { taskId, audioId });
        // Keep the word timings; summarize the (hundreds-long) waveform array.
        const tl = result.data?.data || result.data || result;
        const words = tl?.alignedWords;
        const summary = Array.isArray(words)
          ? { alignedWords: words.map((w) => ({ word: w.word, startS: w.startS, endS: w.endS })), waveformPoints: tl.waveformData?.length ?? 0 }
          : tl;
        return { content: [{ type: 'text', text: `✅ Timestamped lyrics (${Array.isArray(words) ? `${words.length} words` : 'raw'}):\n${JSON.stringify(summary, null, 2)}${Array.isArray(words) && !words.length ? '\n(No aligned words: Suno returned none for this track; custom-lyrics tracks align best.)' : ''}` }] };
      }

      case 'generate_cover_art': {
        const { taskId, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `cover-art-${ts}.png`;
        let outPath = join(resolveOutputDir(args), outFilename);
        const result = await sunoCreate('/api/v1/suno/cover/generate', { taskId });
        const newTaskId = result.data?.taskId || result.taskId;
        if (!newTaskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId: newTaskId, model: 'suno/cover-art', prompt: `cover art for ${taskId}`, filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        const pollResult = await pollSunoTask(newTaskId, pollBudgetMs('audio', args));
        const urls = pollResult.images || pollResult.data?.images || (pollResult.imageUrl ? [pollResult.imageUrl] : []);
        if (!urls.length) return { content: [{ type: 'text', text: `Cover art task ${newTaskId} done but no images.\n${JSON.stringify(pollResult, null, 2)}` }] };
        outPath = await downloadToFile(urls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Cover art generated!\nTask ID: ${newTaskId}\nDownloaded to: ${outPath}` }] };
      }

      case 'create_omni_voice': {
        const { audio_id, name: voiceName, voice_description, example_dialogue } = args;
        const body = { audio_id, name: voiceName };
        if (voice_description) body.voice_description = voice_description;
        if (example_dialogue) body.example_dialogue = example_dialogue;
        const result = await kieRequest('POST', '/api/v1/omni/audio/create', body);
        const data = result.data || result;
        const kieAudioId = data.kieAudioId || data.audio_id || data.id;
        if (!kieAudioId) return { content: [{ type: 'text', text: `Failed.\n${JSON.stringify(result, null, 2)}` }] };
        // Record in taskHistory so list_tasks can recover the ID later in the session.
        trackTask({ taskId: kieAudioId, model: 'gemini-omni/voice', prompt: voiceName, status: 'success', createdAt: new Date().toISOString() });
        return { content: [{ type: 'text', text: `✅ Voice character created!\nName: ${voiceName}\nkieAudioId: ${kieAudioId}\n\nUse this ID in generate_video model_options.audio_ids array (only consumed by model='gemini-omni/video').` }] };
      }

      case 'create_omni_character': {
        const { descriptions, image_urls, audio_ids, character_name } = args;
        if (!Array.isArray(image_urls) || image_urls.length !== 1) {
          return { content: [{ type: 'text', text: `image_urls must be an array with exactly 1 URL (got ${Array.isArray(image_urls) ? image_urls.length + ' items' : typeof image_urls}).` }] };
        }
        const body = { descriptions, image_urls };
        if (Array.isArray(audio_ids) && audio_ids.length) body.audio_ids = audio_ids.slice(0, 3);
        if (character_name) body.character_name = character_name;
        const result = await kieRequest('POST', '/api/v1/omni/character/create', body);
        const data = result.data || result;
        const characterId = data.characterId || data.character_id || data.id;
        if (!characterId) return { content: [{ type: 'text', text: `Failed.\n${JSON.stringify(result, null, 2)}` }] };
        // Record in taskHistory so list_tasks can recover the ID later in the session.
        trackTask({ taskId: characterId, model: 'gemini-omni/character', prompt: character_name || (descriptions ? descriptions.slice(0, 80) : '(unnamed)'), status: 'success', createdAt: new Date().toISOString() });
        return { content: [{ type: 'text', text: `✅ Visual character created!\nName: ${character_name || '(unnamed)'}\ncharacterId: ${characterId}\n\nUse this ID in generate_video model_options.character_ids array (only consumed by model='gemini-omni/video').` }] };
      }

      case 'upload_extend_audio': {
        const { uploadUrl, prompt, continueAt, model, style, title, instrumental, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `upload-extend-${ts}.mp3`;
        // kie documents continue_at as optional, but every call without it fails
        // upstream ("Audio generation failed", refunded) — verified 2026-10-05.
        if (typeof continueAt !== 'number' || continueAt <= 0) {
          return { content: [{ type: 'text', text: 'upload_extend_audio needs continueAt: the second (> 0, < the upload\'s length) where the extension should start. kie fails every request without it.' }], isError: true };
        }
        const body = { uploadUrl, continueAt, instrumental: !!instrumental }; // legacy endpoint rejects a null instrumental
        if (prompt) body.prompt = prompt;
        if (model) body.model = model;
        if (style) body.style = style;
        if (title) body.title = title;
        const result = await sunoCreate('/api/v1/generate/upload-extend', body);
        const newTaskId = result.data?.taskId || result.taskId;
        if (!newTaskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId: newTaskId, model: 'suno/upload-extend', prompt: (prompt || uploadUrl).slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(newTaskId, 'suno/upload-extend', outFilename);
        const pollResult = await pollSunoTask(newTaskId, pollBudgetMs('audio', args));
        const sunoData = pollResult.sunoData || [];
        if (!sunoData.length) return { content: [{ type: 'text', text: `Extend task ${newTaskId} done but no tracks.` }] };
        const files = await downloadSunoTracks(sunoData, outFilename, 'mp3', resolveOutputDir(args));
        return { content: [{ type: 'text', text: `✅ Audio extended!\nTask ID: ${newTaskId}\n${files.map(f => `  → ${f.file}${f.id ? ` [audioId: ${f.id}]` : ''}`).join('\n')}` }] };
      }

      case 'speech_to_text': {
        const { audio_url, language_code, tag_audio_events, diarize, provider = 'nemotron', timestamps, target_language } = args;
        if (provider !== 'elevenlabs') {
          // NVIDIA Nemotron 3.5 Transcribe (Nov 2026): 0.005 cr per second of audio.
          if (timestamps && target_language) return { content: [{ type: 'text', text: 'timestamps and target_language cannot be combined (kie: timestamps are for transcription only).' }], isError: true };
          const nInput = { audio_url };
          if (timestamps) nInput.timestamps = true;
          if (target_language) nInput.target_language = target_language;
          const created = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'nvidia/nemotron-3-5-transcribe', input: nInput });
          const nTaskId = created.data?.taskId;
          if (!nTaskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(created, null, 2)}` }], isError: true };
          trackTask({ taskId: nTaskId, model: 'nvidia/nemotron-3-5-transcribe', prompt: audio_url.slice(0, 80), status: 'polling', createdAt: new Date().toISOString() });
          if (args.wait === false) return submitOnly(nTaskId, 'nvidia/nemotron-3-5-transcribe', '');
          const rec = await pollTask(nTaskId, pollBudgetMs('speech', args));
          let ro = {};
          try { ro = (typeof rec.resultJson === 'string' ? JSON.parse(rec.resultJson) : rec.resultJson)?.resultObject || {}; } catch { /* raw below */ }
          const lines = [`✅ ${target_language ? `Translation (→ ${target_language})` : 'Transcription'} complete — Nemotron 3.5`, `Task ID: ${nTaskId}`];
          if (ro.duration) lines.push(`Audio: ${ro.duration}s · Cost: ${formatCost('nvidia/nemotron-3-5-transcribe', rec)}`);
          if (timestamps && ro.url) {
            try {
              const full = await (await fetch(ro.url)).json();
              const p = join(resolveOutputDir(args), `transcript-${nTaskId.slice(0, 8)}.json`);
              writeFileSync(p, JSON.stringify(full, null, 2));
              lines.push(`Word timings + speakers saved to: ${p} (${full.words?.length ?? 0} words, ${new Set((full.words || []).map((w) => w.speaker)).size} speaker(s))`);
              if (full.text_with_speakers) lines.push('', full.text_with_speakers);
            } catch (e) { lines.push(`Full result (word timings, ~14 days): ${ro.url}`); }
          } else if (ro.url) lines.push(`Full result JSON (expires ~14 days): ${ro.url}`);
          if (!(timestamps && ro.url)) lines.push('', ro.text ?? (typeof rec.resultJson === 'string' ? rec.resultJson : JSON.stringify(rec.resultJson)));
          return { content: [{ type: 'text', text: lines.join('\n') }] };
        }
        const input = { audio_url };
        if (language_code) input.language_code = language_code;
        if (tag_audio_events !== undefined) input.tag_audio_events = tag_audio_events;
        if (diarize !== undefined) input.diarize = diarize;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'elevenlabs/speech-to-text', input });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'elevenlabs/speech-to-text', prompt: audio_url.slice(0, 80), status: 'polling', createdAt: new Date().toISOString() });
        const pollResult = await pollTask(taskId, pollBudgetMs('speech', args));
        const transcription = pollResult.resultJson || pollResult;
        return { content: [{ type: 'text', text: `✅ Transcription complete!\nTask ID: ${taskId}\n\n${typeof transcription === 'string' ? transcription : JSON.stringify(transcription, null, 2)}` }] };
      }

      // ── File Upload ──

      case 'upload_file': {
        const { file_path, file_url, base64_data, upload_path = 'uploads', file_name } = args;
        const UPLOAD_BASE = 'https://kieai.redpandaai.co';

        if (file_path) {
          // Local file → kie's multipart stream endpoint. No base64 anywhere in
          // the chain, so the ~11.7K-char tool-argument truncation (#68) and the
          // atob failure class (#62) cannot occur. Only meaningful when the
          // server shares a filesystem with the caller (stdio — the normal case).
          if (!isAbsolute(file_path)) {
            return { content: [{ type: 'text', text: `file_path must be an absolute path (got: ${file_path}).` }], isError: true };
          }
          if (!existsSync(file_path) || !statSync(file_path).isFile()) {
            return { content: [{ type: 'text', text: `file_path does not exist or is not a file: ${file_path}\nNote: the path is read by the MCP server process — if the server runs on a different machine (HTTP mode), use base64_data or file_url instead.` }], isError: true };
          }
          const size = statSync(file_path).size;
          const MAX_UPLOAD = 100 * 1024 * 1024;
          if (size > MAX_UPLOAD) {
            return { content: [{ type: 'text', text: `File is ${(size / 1048576).toFixed(1)}MB — larger than the 100MB upload guard for kie temp storage.` }], isError: true };
          }
          const bytes = readFileSync(file_path);
          // Only media leaves the machine: upload_file publishes the file at a
          // public URL, so an arbitrary path (~/.ssh/id_rsa, .env) would be an
          // exfiltration primitive for a prompt-injected agent. Checked on the
          // BYTES, so renaming a secret to .png doesn't get it through.
          if (!sniffFileExt(bytes)) {
            return { content: [{ type: 'text', text: `Refusing to upload ${file_path}: its contents are not a recognized image, audio, video or PDF file. upload_file only publishes media (JPEG/PNG/WebP/GIF, MP4/MOV/WebM, MP3/WAV/M4A/AAC/OGG/FLAC, MIDI, PDF).` }], isError: true };
          }
          const { name, renamedFrom } = fixImageFilename(sanitizeFilename(file_name) || basename(file_path), bytes);
          const realExt = sniffImageExt(bytes);
          const form = new FormData();
          form.append('file', new Blob([bytes], realExt ? { type: IMAGE_MIME[realExt] } : {}), name);
          form.append('uploadPath', upload_path);
          form.append('fileName', name);
          const res = await fetch(`${UPLOAD_BASE}/api/file-stream-upload`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${API_KEY}` },
            body: form,
          });
          const result = await res.json().catch(() => null);
          if (!result || (!result.success && result.code !== 200)) {
            return { content: [{ type: 'text', text: `Upload failed: ${result ? JSON.stringify(result) : `HTTP ${res.status}`}` }], isError: true };
          }
          return { content: [{ type: 'text', text: `✅ File uploaded!\nURL: ${result.data?.fileUrl || result.data?.downloadUrl}\nFile: ${result.data?.fileName || name} (${result.data?.fileSize ?? size} bytes)\nExpires: ${result.data?.expiresAt || '~3 days (kie temp storage)'}${renameNote(renamedFrom, name)}` }] };
        }

        if (file_url) {
          // kie's servers fetch the URL — anything not publicly reachable fails
          // with an opaque upstream error. Catch the obvious cases first (#29).
          let host = '';
          try { host = new URL(file_url).hostname; } catch { return { content: [{ type: 'text', text: `file_url is not a valid URL: ${file_url}` }], isError: true }; }
          if (await isPrivateUrl(file_url)) {
            return { content: [{ type: 'text', text: `file_url points at a private/local address (${host}) that kie.ai's servers cannot reach — the URL must be PUBLICLY accessible. For local files, read the file and use base64_data instead.` }], isError: true };
          }
          const body = { fileUrl: file_url, uploadPath: upload_path };
          // Sniff the source's first bytes so the stored name (and therefore the
          // served Content-Type) matches the real format, not the URL's extension.
          let head = null;
          try {
            const r = await fetch(file_url, { headers: { Range: 'bytes=0-31' }, signal: AbortSignal.timeout(8000) });
            if (r.ok) head = Buffer.from(await r.arrayBuffer()).subarray(0, 32);
          } catch { /* best-effort */ }
          let urlName = '';
          try { urlName = decodeURIComponent(basename(new URL(file_url).pathname)); } catch { /* ignore */ }
          const fixedUrlName = fixImageFilename(file_name || urlName, head);
          if (file_name || fixedUrlName.renamedFrom) body.fileName = fixedUrlName.name;
          const res = await fetch(`${UPLOAD_BASE}/api/file-url-upload`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const result = await res.json();
          if (!result.success && result.code !== 200) {
            return { content: [{ type: 'text', text: `Upload failed: ${JSON.stringify(result)}\nNote: kie.ai's servers must be able to fetch this URL — it needs to be publicly reachable (no auth, not expired). For local or private files, use base64_data.` }], isError: true };
          }
          return { content: [{ type: 'text', text: `✅ File uploaded!\nURL: ${result.data?.fileUrl || result.data?.downloadUrl}\nFile: ${result.data?.fileName || ''} (${result.data?.fileSize ?? '?'} bytes)\nExpires: ${result.data?.expiresAt || '~3 days (kie temp storage)'}${renameNote(fixedUrlName.renamedFrom, fixedUrlName.name)}` }] };
        }

        if (base64_data) {
          // Normalize + validate before hitting kie (data-URI prefix strip,
          // whitespace removal, base64url→base64, length/char checks). A clear
          // client-side error beats kie's opaque doubled-atob failure (#29, #62).
          const norm = normalizeBase64(base64_data);
          if (norm.error) return { content: [{ type: 'text', text: `Invalid base64_data: ${norm.error}` }], isError: true };
          const raw = norm.data;
          const body = { base64Data: raw, uploadPath: upload_path };
          const head = Buffer.from(raw.slice(0, 44), 'base64');
          const b64Name = fixImageFilename(file_name || (norm.ext ? `upload-${Date.now()}.${norm.ext}` : ''), head);
          if (b64Name.name) body.fileName = b64Name.name;
          const res = await fetch(`${UPLOAD_BASE}/api/file-base64-upload`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const result = await res.json();
          if (!result.success && result.code !== 200) return { content: [{ type: 'text', text: `Upload failed: ${JSON.stringify(result)}` }], isError: true };
          return { content: [{ type: 'text', text: `✅ File uploaded!\nURL: ${result.data?.fileUrl || result.data?.downloadUrl}\nFile: ${result.data?.fileName || ''} (${result.data?.fileSize ?? '?'} bytes)\nExpires: ${result.data?.expiresAt || '~3 days (kie temp storage)'}${renameNote(b64Name.renamedFrom, b64Name.name)}` }] };
        }

        return { content: [{ type: 'text', text: 'Provide file_path (local file — preferred), file_url (public URL), or base64_data.' }] };
      }

      // ── Veo Extend & Upscale ──

      case 'profile_brief': {
        const { profile: profileId, request } = args;
        if (!profileId && !request) {
          const list = Object.values(PROFILES).map((p) => `- ${p.id}: ${p.name} — ${p.summary}`).join('\n');
          return { content: [{ type: 'text', text: `Available vertical profiles:\n${list}\n\nCall profile_brief with { profile: "<id>", request: "<user request>" }.` }] };
        }
        let chosen = profileId && PROFILES[profileId];
        let inferenceNote = '';
        if (!chosen) {
          if (profileId) {
            return { content: [{ type: 'text', text: `Unknown profile "${profileId}". Available: ${Object.keys(PROFILES).join(', ')}` }], isError: true };
          }
          const ranked = inferProfile(request);
          if (!ranked.length) {
            const list = Object.keys(PROFILES).join(', ');
            return { content: [{ type: 'text', text: `Could not infer a profile from the request. Available: ${list}. Pick one explicitly, or proceed without a profile using list_models.` }] };
          }
          chosen = PROFILES[ranked[0].id];
          const alts = ranked.slice(1).map((r) => r.id).join(', ');
          inferenceNote = `\n(Inferred profile: ${chosen.id}${alts ? `; alternatives: ${alts}` : ''} — override with an explicit profile id if wrong.)\n`;
        }
        return { content: [{ type: 'text', text: inferenceNote + renderProfileBrief(chosen, request) }] };
      }

      // Kie Image / Video Upscale (Nov 2026) — source URL in, one upscaled file out.
      case 'upscale_image':
      case 'upscale_video': {
        const isVideo = name === 'upscale_video';
        const src = isVideo ? args.video_url : args.image_url;
        if (!src) return { content: [{ type: 'text', text: `${name} needs ${isVideo ? 'video_url' : 'image_url'} (a public URL — upload local files with upload_file first).` }], isError: true };
        const nb3 = !isVideo && args.model === 'nano-banana-3';
        const upModel = isVideo ? 'video/upscale' : nb3 ? 'nano-banana-3-upscale' : 'kie/image-upscale';
        const upInput = isVideo ? { video_url: src, resolution: args.resolution || '2K' }
          : nb3 ? { image_url: src, resolution: args.resolution || '2K', ...(args.output_format && args.output_format !== 'auto' ? { output_format: args.output_format } : {}) }
          : { image_url: src, upscale_factor: String(args.upscale_factor ?? '2') };
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const nb3Ext = { png: 'png', webp: 'webp' }[args.output_format] || 'jpg';
        const outFilename = sanitizeFilename(args.filename) || (isVideo ? `upscaled-${upInput.resolution}-${ts}.mp4` : nb3 ? `upscaled-nb3-${upInput.resolution}-${ts}.${nb3Ext}` : `upscaled-${upInput.upscale_factor}x-${ts}.png`);
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: upModel, input: upInput });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start the upscale — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        const upEntry = { taskId, model: upModel, prompt: src.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() };
        trackTask(upEntry);
        if (args.wait === false) return submitOnly(taskId, upModel, outFilename);
        const pollResult = await pollTask(taskId, pollBudgetMs(isVideo ? 'video' : 'image', args));
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Upscale task ${taskId} done but no result URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };
        const outPath = await downloadToFile(resultUrls[0], join(resolveOutputDir(args), outFilename));
        upEntry.status = 'downloaded'; appendTaskLog(upEntry);
        return { content: [{ type: 'text', text: [`✅ ${isVideo ? `Video upscaled to ${upInput.resolution}` : nb3 ? `Image upscaled to ${upInput.resolution} (Nano Banana 3)` : `Image upscaled ${upInput.upscale_factor}x`}!`, `Task ID: ${taskId}`, `Cost: ${formatCost(upModel, pollResult)}`, ``, `Downloaded to: ${outPath}`, `Result URL: ${resultUrls[0]}`].join('\n') }] };
      }

      case 'seedream_layer_decompose': {
        const { image_url, prompt = '', tier = 'pro', size = 'auto', filename, max_images, text_recognition, num_layers, layer_prompts } = args;
        const nb3 = tier === 'nb3';
        const output_format = nb3 ? 'png' : (args.output_format || 'png');
        const layerModel = { flash: 'seedream/5-flash-layer-decomposition', '5.5': 'seedream/5-5-layer-decomposition', nb3: 'nano-banana-3-layer-decomposition' }[tier] || 'seedream/5-pro-layer-decomposition';
        if (!nb3 && (num_layers !== undefined || layer_prompts !== undefined || args.aspect_ratio !== undefined)) return { content: [{ type: 'text', text: 'num_layers, layer_prompts and aspect_ratio are Nano Banana 3 options — set tier: "nb3".' }], isError: true };
        if (nb3) {
          if (!['auto', '1K', '2K', '4K', '8K'].includes(size)) return { content: [{ type: 'text', text: 'tier "nb3" takes size 1K, 2K, 4K or 8K (auto = 1K).' }], isError: true };
          if (num_layers !== undefined && (!Number.isInteger(num_layers) || num_layers < 3 || num_layers > 6)) return { content: [{ type: 'text', text: 'num_layers must be an integer from 3 to 6 (it includes the background layer); omit it for auto.' }], isError: true };
          if (layer_prompts !== undefined && (!Array.isArray(layer_prompts) || layer_prompts.length < 3 || layer_prompts.length > 6 || layer_prompts.some((t) => typeof t !== 'string' || !t.trim() || t.length > 500))) return { content: [{ type: 'text', text: 'layer_prompts needs 3 to 6 non-empty descriptions of ≤ 500 chars (the first is the background layer).' }], isError: true };
          if (layer_prompts && num_layers !== undefined && num_layers !== layer_prompts.length) return { content: [{ type: 'text', text: 'num_layers must equal the number of layer_prompts (or be omitted).' }], isError: true };
          if (prompt.length > 2000) return { content: [{ type: 'text', text: 'tier "nb3" prompts are limited to 2,000 characters.' }], isError: true };
        }
        if (tier === 'pro' && !prompt) return { content: [{ type: 'text', text: 'tier "pro" needs a prompt describing which elements to separate (tiers "flash" and "5.5" can run without one).' }], isError: true };
        if (tier !== '5.5' && (max_images !== undefined || text_recognition !== undefined)) return { content: [{ type: 'text', text: 'max_images and text_recognition are Seedream 5.5 options — set tier: "5.5".' }], isError: true };
        if (max_images !== undefined && (!Number.isInteger(max_images) || max_images < 2 || max_images > 100)) return { content: [{ type: 'text', text: 'max_images must be an integer from 2 to 100 (it includes the base image).' }], isError: true };
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const ext = output_format === 'jpeg' ? 'jpg' : 'png';
        const outFilename = sanitizeFilename(filename) || `${nb3 ? 'nb3' : 'seedream'}-layers-${ts}.${ext}`;

        const layerInput = nb3
          ? { image_url, resolution: size === 'auto' ? '1K' : size, ...(args.aspect_ratio ? { aspect_ratio: args.aspect_ratio } : {}), ...(num_layers !== undefined ? { num_layers } : {}), ...(layer_prompts ? { layer_prompts } : {}) }
          : { image_url, size, output_format };
        if (prompt) layerInput.prompt = prompt;
        if (max_images !== undefined) layerInput.max_images = max_images;
        if (text_recognition !== undefined) layerInput.text_recognition = text_recognition;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: layerModel, input: layerInput });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start layer decomposition — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        const taskEntry = { taskId, model: layerModel, prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() };
        trackTask(taskEntry);
        if (args.wait === false) return submitOnly(taskId, layerModel, outFilename);

        const pollResult = await pollTask(taskId, pollBudgetMs('image', args));
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Layer task ${taskId} done but no URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };

        const files = [];
        for (let i = 0; i < resultUrls.length; i++) {
          let path = join(resolveOutputDir(args), i === 0 ? outFilename : outFilename.replace(new RegExp(`\\.${ext}$`), `-${i + 1}.${ext}`));
          path = await downloadToFile(resultUrls[i], path);
          files.push(path);
        }
        taskEntry.status = 'downloaded'; appendTaskLog(taskEntry);
        return {
          content: [{
            type: 'text',
            text: [
              `✅ Decomposed into ${resultUrls.length} layer(s)!`,
              `Task ID: ${taskId}`,
              `Cost: ${formatCost(layerModel, pollResult)} (billed per output layer)`,
              ...files.map((f) => `  → ${f}`),
              `Result URL(s) (temporary ~24h): `,
              ...resultUrls.map((u) => `  → ${u}`),
            ].join('\n'),
          }],
        };
      }

      // Nano Banana 3 Segment (Dec 2026, #157) — one transparent PNG per object in resultJson.resultUrls.
      case 'nano_banana_segment': {
        const { image_url, objects, marked_image_url, placement, resolution = '1K', prompt, filename } = args;
        if (!image_url) return { content: [{ type: 'text', text: 'nano_banana_segment needs image_url (a public PNG/JPEG URL — upload local files with upload_file first).' }], isError: true };
        if (!objects?.length && !marked_image_url) return { content: [{ type: 'text', text: 'nano_banana_segment needs objects (1-6 descriptions), marked_image_url, or both.' }], isError: true };
        if (objects !== undefined && (!Array.isArray(objects) || objects.length > 6 || objects.some((t) => typeof t !== 'string' || !t.trim() || t.length > 200))) return { content: [{ type: 'text', text: 'objects takes 1 to 6 non-empty descriptions of ≤ 200 chars each.' }], isError: true };
        if (prompt && prompt.length > 500) return { content: [{ type: 'text', text: 'prompt is limited to 500 characters.' }], isError: true };
        const segModel = 'nano-banana-3-segment';
        const segInput = { image_url, resolution };
        if (objects?.length) segInput.objects = objects;
        if (marked_image_url) segInput.marked_image_url = marked_image_url;
        if (placement) segInput.placement = placement;
        if (prompt) segInput.prompt = prompt;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `nb3-segment-${ts}.png`;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: segModel, input: segInput });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start the segment task — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        const segEntry = { taskId, model: segModel, prompt: (objects?.join(', ') || 'marked object').slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() };
        trackTask(segEntry);
        if (args.wait === false) return submitOnly(taskId, segModel, outFilename);
        const pollResult = await pollTask(taskId, pollBudgetMs('image', args));
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Segment task ${taskId} done but no result URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };
        const files = [];
        for (let i = 0; i < resultUrls.length; i++) {
          const path = join(resolveOutputDir(args), i === 0 ? outFilename : outFilename.replace(/(\.[a-z0-9]+)?$/i, (e) => `-${i + 1}${e || ''}`));
          files.push(await downloadToFile(resultUrls[i], path));
        }
        segEntry.status = 'downloaded'; appendTaskLog(segEntry);
        return { content: [{ type: 'text', text: [`✅ Cut out ${resultUrls.length} object${resultUrls.length > 1 ? 's' : ''}!`, `Task ID: ${taskId}`, `Cost: ${formatCost(segModel, pollResult)} (billed per output image)`, ...files.map((f, i) => `  → ${objects?.[i] ? `${objects[i]}: ` : ''}${f}`), `Result URL(s) (temporary ~24h): `, ...resultUrls.map((u) => `  → ${u}`)].join('\n') }] };
      }

      // KIE NSFW Moderation (Nov 2026) — verdict JSON in resultJson.resultObject, no file.
      case 'moderate_content': {
        const { text, image_url, scene = 'social' } = args;
        if (!text && !image_url) return { content: [{ type: 'text', text: 'moderate_content needs text, image_url, or both.' }], isError: true };
        if (text !== undefined && (typeof text !== 'string' || text.length > 12000)) return { content: [{ type: 'text', text: `text must be a string of at most 12,000 characters (got ${typeof text === 'string' ? text.length : typeof text}).` }], isError: true };
        if (image_url && !/^https?:\/\//i.test(image_url)) return { content: [{ type: 'text', text: 'image_url must be a public http(s) URL — upload local files with upload_file first.' }], isError: true };
        if (!['social', 'strict', 'adult'].includes(scene)) return { content: [{ type: 'text', text: 'scene must be social, strict or adult.' }], isError: true };
        const modInput = { scene };
        if (text) modInput.text = text;
        if (image_url) modInput.image_url = image_url;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'kie/nsfw-moderation', input: modInput });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start the moderation check — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'kie/nsfw-moderation', prompt: (text || image_url).slice(0, 80), filename: '', status: 'polling', createdAt: new Date().toISOString() });
        if (args.wait === false) return submitOnly(taskId, 'kie/nsfw-moderation', '');
        const pollResult = await pollTask(taskId, pollBudgetMs('image', args));
        let rj = pollResult.resultJson;
        try { rj = typeof rj === 'string' ? JSON.parse(rj) : rj; } catch { /* leave raw */ }
        const r = rj?.resultObject;
        if (!r?.suggestion) return { content: [{ type: 'text', text: `Moderation task ${taskId} finished without a verdict.\nRaw: ${JSON.stringify(pollResult, null, 2)}` }] };
        const block = r.suggestion === 'block';
        const img = r.details?.image, txt = r.details?.text;
        const lines = [
          `${block ? '🚫 BLOCK' : '✅ PASS'} — scene "${scene}", NSFW level: ${r.nsfw_level ?? 'n/a'}${typeof r.minor_risk === 'number' ? `, minor risk ${r.minor_risk}` : ''}`,
          txt ? `Text: level ${txt.nsfw_level}, unsafe score ${txt.unsafe_score}${txt.categories?.length ? `, categories: ${txt.categories.join(', ')}` : ''}${txt.age_signals?.length ? `, age signals: ${txt.age_signals.join(', ')}` : ''}` : null,
          img ? `Image (${img.image_type || r.image_type || '?'}): level ${img.nsfw_level}, unsafe score ${img.unsafe_score}${img.categories?.length ? `, categories: ${img.categories.join(', ')}` : ''}${img.faces?.length ? `, ${img.faces.length} face(s), youngest est. age ${img.min_face_age ?? '?'}` : ''}` : null,
          r.reasons?.length ? `Reasons: ${r.reasons.join('; ')}` : null,
          r.other_categories?.length ? `Other harmful categories (do not affect the verdict): ${r.other_categories.join(', ')}` : null,
          `Task ID: ${taskId}`,
          `Cost: ${formatCost('kie/nsfw-moderation', pollResult)}`,
          `Act on the verdict only — scores and levels may change as kie updates its detection rules.`,
        ].filter(Boolean);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }

      case 'grok_segment_map': {
        const { task_id } = args;
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: 'grok-imagine-image-2-0/segment-map', input: { task_id } });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start segmentation — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        trackTask({ taskId, model: 'grok-imagine-image-2-0/segment-map', prompt: `segment ${task_id}`, filename: '', status: 'polling', createdAt: new Date().toISOString() });

        const pollResult = await pollTask(taskId, pollBudgetMs('image', args));
        let parsed = pollResult.resultJson;
        try { parsed = typeof parsed === 'string' ? JSON.parse(parsed) : parsed; } catch { /* leave raw */ }
        const segments = parsed?.resultObject?.segments || parsed?.segments || [];
        if (!segments.length) return { content: [{ type: 'text', text: `Segment task ${taskId} done but no segments returned.\nRaw: ${JSON.stringify(pollResult, null, 2)}` }] };

        return {
          content: [{
            type: 'text',
            text: [
              `✅ Segment map ready (FREE — 0 credits). ${segments.length} region(s) in task ${task_id}:`,
              ...segments.map((seg) => `  [${seg.index}] ${seg.name}${seg.maskUrl ? `  — mask: ${seg.maskUrl}` : ''}`),
              ``,
              `Next: grok_image_edit with task_id="${task_id}" and mask_indexs=[...] choosing regions by name above.`,
            ].join('\n'),
          }],
        };
      }

      case 'grok_image_edit': {
        const { task_id, prompt, mask_indexs, image_urls, aspect_ratio, filename } = args;
        // Two upstream modes: region-targeted (task_id + mask_indexs) or
        // whole-image on any URL (image_urls + aspect_ratio, added by kie Aug 2026).
        const regionMode = !!task_id;
        const wholeMode = Array.isArray(image_urls) && image_urls.length > 0;
        if (regionMode === wholeMode) {
          return { content: [{ type: 'text', text: 'Pass EITHER task_id + mask_indexs (region mode, after grok_segment_map) OR image_urls + aspect_ratio (whole-image mode on any image) — exactly one of the two.' }], isError: true };
        }
        if (regionMode && (!Array.isArray(mask_indexs) || mask_indexs.length === 0)) {
          return { content: [{ type: 'text', text: 'Region mode needs a non-empty mask_indexs array — run grok_segment_map first to get region indices.' }], isError: true };
        }
        if (wholeMode && !aspect_ratio) {
          return { content: [{ type: 'text', text: 'Whole-image mode requires aspect_ratio (auto, 1:1, 2:3, 3:2, 16:9 or 9:16 — auto keeps the input\'s shape).' }], isError: true };
        }
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `grok2-edit-${ts}.jpg`;
        let outPath = join(resolveOutputDir(args), outFilename);

        // kie split the endpoint (Sept 2026): region edits moved to …/segment-edit;
        // …/image-edit now only takes whole-image input and rejects task_id+mask_indexs
        // with "This field is required" (verified live 2026-09-28).
        const editModel = regionMode ? 'grok-imagine-image-2-0/segment-edit' : 'grok-imagine-image-2-0/image-edit';
        if (wholeMode && image_urls.length > 5) {
          return { content: [{ type: 'text', text: `Whole-image mode accepts at most 5 image_urls (got ${image_urls.length}).` }], isError: true };
        }
        const input = regionMode ? { task_id, prompt, mask_indexs } : { prompt, image_urls, aspect_ratio };
        const result = await kieRequest('POST', '/api/v1/jobs/createTask', { model: editModel, input });
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed to start edit — no taskId.\n${JSON.stringify(result, null, 2)}` }] };
        const taskEntry = { taskId, model: editModel, prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() };
        trackTask(taskEntry);
        if (args.wait === false) return submitOnly(taskId, editModel, outFilename);

        const pollResult = await pollTask(taskId, pollBudgetMs('image', args));
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Edit task ${taskId} done but no URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };

        outPath = await downloadToFile(resultUrls[0], outPath);
        taskEntry.status = 'downloaded'; appendTaskLog(taskEntry);
        return {
          content: [{
            type: 'text',
            text: [
              regionMode ? `✅ Region edit done!` : `✅ Image edit done!`,
              `Task ID: ${taskId}  (chain again: grok_segment_map / grok_image_edit on this ID for another 4 cr round)`,
              regionMode ? `Edited regions: [${mask_indexs.join(', ')}] of source ${task_id}` : `Whole-image edit of ${image_urls.length} input image(s)`,
              `Cost: ${formatCost(editModel, pollResult)}`,
              `Downloaded to: ${outPath}`,
              `Result URL (temporary ~24h; not pattern-stable): ${resultUrls[0]}`,
            ].join('\n'),
          }],
        };
      }

      case 'veo_extend': {
        const { task_id, prompt, model = 'fast', seeds, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `veo-extend-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);

        const body = { taskId: task_id, prompt, model };
        if (seeds !== undefined) body.seeds = seeds;

        const result = await kieRequest('POST', '/api/v1/veo/extend', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: 'veo/extend', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });

        const pollResult = await pollTask(taskId, pollBudgetMs('video', args), 'veo-3/text-to-video');
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Extend task ${taskId} done but no URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };

        outPath = await downloadToFile(resultUrls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Veo video extended!\nTask ID: ${taskId}\nDownloaded to: ${outPath}` }] };
      }

      case 'veo_upscale_1080p': {
        const { task_id, index = 0, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `veo-1080p-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);

        // 1080p uses GET; kie returns code 500 during processing (kieRequest would
        // throw), then code 200 + data.resultUrl on success. Use the tolerant fetch.
        const maxWait = 180000; // 3 min
        const start = Date.now();
        let resultUrl = null;
        while (Date.now() - start < maxWait) {
          const json = await fetchVeoUpscalePoll('GET', `/api/v1/veo/get-1080p-video?taskId=${task_id}&index=${index}`);
          resultUrl = extractUpscaleUrl(json);
          if (resultUrl) break;
          await new Promise((r) => setTimeout(r, 20000));
        }
        if (!resultUrl) return { content: [{ type: 'text', text: `1080p upscale timed out for task ${task_id}. Try again in a minute.` }] };

        outPath = await downloadToFile(resultUrl, outPath);
        return { content: [{ type: 'text', text: `✅ Veo 1080p upscale complete!\nDownloaded to: ${outPath}` }] };
      }

      case 'veo_upscale_4k': {
        const { task_id, index = 0, filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `veo-4k-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);

        // 4K uses POST; first call kicks off the upscale (billed immediately), then
        // every subsequent POST polls. kie returns code 422 with msg "...processing..."
        // while running AND code 422 with msg "generated successfully" + data.resultUrls
        // populated on terminal state. kieRequest would throw on every poll (including
        // the success one) — use the tolerant fetch instead.
        const body = { taskId: task_id, index };
        let json = await fetchVeoUpscalePoll('POST', '/api/v1/veo/get-4k-video', body);
        let resultUrl = extractUpscaleUrl(json);

        const maxWait = 600000; // 10 min for 4K
        const start = Date.now();
        while (!resultUrl && Date.now() - start < maxWait) {
          await new Promise((r) => setTimeout(r, 30000));
          json = await fetchVeoUpscalePoll('POST', '/api/v1/veo/get-4k-video', body);
          resultUrl = extractUpscaleUrl(json);
        }
        if (!resultUrl) return { content: [{ type: 'text', text: `4K upscale timed out for task ${task_id}. May still be processing — try again.` }] };

        outPath = await downloadToFile(resultUrl, outPath);
        return { content: [{ type: 'text', text: `✅ Veo 4K upscale complete!\nDownloaded to: ${outPath}` }] };
      }

      // ── Runway Extend ──

      case 'runway_extend': {
        const { task_id, prompt, quality = '720p', filename } = args;
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const outFilename = sanitizeFilename(filename) || `runway-extend-${ts}.mp4`;
        let outPath = join(resolveOutputDir(args), outFilename);

        const body = { taskId: task_id, prompt, quality };
        const result = await kieRequest('POST', '/api/v1/runway/extend', body);
        const taskId = result.data?.taskId || result.taskId;
        if (!taskId) return { content: [{ type: 'text', text: `Failed — no taskId.\n${JSON.stringify(result, null, 2)}` }] };

        trackTask({ taskId, model: 'runway/extend', prompt: prompt.slice(0, 80), filename: outFilename, status: 'polling', createdAt: new Date().toISOString() });

        // Runway uses its own poll endpoint
        const pollResult = await pollTask(taskId, pollBudgetMs('video', args), 'runway/text-to-video');
        const resultUrls = extractResultUrls(pollResult);
        if (resultUrls.length === 0) return { content: [{ type: 'text', text: `Extend task ${taskId} done but no URLs.\n${JSON.stringify(pollResult, null, 2)}` }] };

        outPath = await downloadToFile(resultUrls[0], outPath);
        return { content: [{ type: 'text', text: `✅ Runway video extended!\nTask ID: ${taskId}\nDownloaded to: ${outPath}` }] };
      }

      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
    }
  } catch (error) {
    let text = `Error: ${error.message}`;
    // Errors tagged with a taskId (poll timeouts / task failures) get recovery
    // guidance so callers never re-submit (and re-bill) a task that may still
    // be running upstream. See issue #21.
    if (error.taskId) {
      const entry = taskHistory.find((t) => t.taskId === error.taskId);
      if (entry) { entry.status = error.taskStillRunning ? 'timeout' : 'failed'; appendTaskLog(entry); }
      if (error.taskStillRunning) {
        text += [
          ``,
          ``,
          `⚠️ The task may still be RUNNING upstream and has likely been billed — do NOT retry the generation.`,
          `Recover the result instead:`,
          `  1. check_task task_id=${error.taskId}   (repeat until state is success/fail)`,
          `  2. download_result task_id=${error.taskId}${entry?.filename ? ` filename=${entry.filename}` : ''}`,
          `The task also appears in list_tasks.`,
        ].join('\n');
      } else {
        text += `\n\nTask ID: ${error.taskId} — the task failed upstream (failed tasks are typically not billed; verify with check_credits). Inspect with check_task task_id=${error.taskId}.`;
        // kie's bare "Internal Error" (failCode 500) is a provider-side outage, not a
        // bad request — replaying the identical input succeeds once it clears
        // (observed 2026-09-22/23 for ElevenLabs, nano-banana-edit and Gemini Omni 1.1 Flash). Stop agents
        // from burning turns tweaking voices/prompts, and point at a fallback.
        if (/unable to generate audio/i.test(error.message) && entry?.model?.startsWith('veo-') && entry.model.includes('image-to-video')) {
          // Measured 2026-09-24 (20 veo I2V runs): a Content-Type/bytes mismatch
          // failed 7/7 (now blocked by the preflight above); correctly-typed images
          // still hit this ~50% of the time, less often with an explicit sound cue.
          text += `\n\nℹ️ Veo image-to-video fails this way intermittently (Google's audio pass). It is not a problem with your subject or the image type (generate_video already checks that). Retry the SAME call, and add an explicit sound cue to the prompt, e.g. "SFX: quiet office room tone." Across 13 correctly-typed test runs, ~60% succeeded with a cue vs ~20% without. A different I2V model (kling/image-to-video, grok-imagine-video-1-5-preview) avoids it.`;
        } else if (/internal error|try again|upstream api service timed out/i.test(error.message)) {
          const fallback = upstreamFallback(entry?.model);
          text += `\n\nℹ️ This is a kie.ai-side outage for this model, not a problem with your input — do NOT change the prompt, voice, or parameters. Retry the same call in a few minutes${fallback ? `, or switch to ${fallback}` : ', or switch to a different model'}.`;
        }
      }
    }
    return { content: [{ type: 'text', text }], isError: true };
  }
};

// Factory to create a configured server instance
function createMcpServer() {
  const s = new Server(SERVER_INFO, SERVER_CAPS);
  s.setRequestHandler(ListToolsRequestSchema, handleListTools);
  s.setRequestHandler(CallToolRequestSchema, handleCallTool);
  // MCP prompts: each vertical profile doubles as a server prompt, so clients
  // that surface prompts (e.g. Claude Code slash commands) get /kie-art:<id>.
  s.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: Object.values(PROFILES).map((p) => ({
      name: p.id,
      description: `${p.name} — ${p.summary}`,
      arguments: [{ name: 'request', description: 'What you want to create', required: false }],
    })),
  }));
  s.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const p = PROFILES[req.params.name];
    if (!p) throw new Error(`Unknown prompt: ${req.params.name}`);
    const request = req.params.arguments?.request || '';
    return {
      description: p.name,
      messages: [{ role: 'user', content: { type: 'text', text: renderProfileBrief(p, request) + '\n\nUsing this brief: ask me the unanswered intake questions conversationally, then generate with the routed model and prompt formula.' } }],
    };
  });
  return s;
}

// ── HTTP request guards (pure; unit-tested) ──
function csvEnv(v) {
  return String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
}
function isLoopbackHost(h) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(h).toLowerCase());
}
function safeEqual(a, b) {
  const ab = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
// Returns null when the request may proceed, else { status, message }.
function checkHttpRequest(headers, cfg, { skipAuth = false } = {}) {
  const origin = headers.origin;
  if (origin && !cfg.allowedOrigins.includes(origin)) {
    return { status: 403, message: `Origin ${origin} is not allowed. Add it to KIE_MCP_ALLOWED_ORIGINS to permit browser clients from it.` };
  }
  // DNS-rebinding guard: on loopback, the Host header must name this machine.
  const hostName = String(headers.host || '').replace(/:\d+$/, '').toLowerCase();
  if (cfg.allowedHosts.length ? !cfg.allowedHosts.map((h) => h.toLowerCase()).includes(hostName) && !(cfg.loopbackOnly && isLoopbackHost(hostName))
    : cfg.loopbackOnly && !isLoopbackHost(hostName)) {
    return { status: 403, message: `Host ${hostName || '(missing)'} is not allowed. Add it to KIE_MCP_ALLOWED_HOSTS if this is intended.` };
  }
  if (skipAuth) return null;
  const m = String(headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m || !cfg.token || !safeEqual(m[1].trim(), cfg.token)) {
    return { status: 401, message: 'Unauthorized: send "Authorization: Bearer <KIE_MCP_AUTH_TOKEN>".' };
  }
  return null;
}

// ─── Dual-Mode Transport ───
// Default: stdio (for Claude Code local use)
// --http or --port=N: HTTP Streamable transport (for Cowork / remote use)

const args = process.argv.slice(2);
const httpFlag = args.includes('--http') || args.some(a => a.startsWith('--port'));
const portArg = args.find(a => a.startsWith('--port='));
const PORT = portArg ? parseInt(portArg.split('=')[1]) : parseInt(process.env.KIE_MCP_PORT || '3100');
// HTTP mode security (5.2.2): loopback by default, bearer token required,
// browser Origins and Host headers allowlisted. Before this, --http listened on
// 0.0.0.0 with CORS * and no auth — any web page (or anyone reaching an ngrok
// URL) could call upload_file file_path and exfiltrate local files.
const HTTP_HOST = process.env.KIE_MCP_HOST || '127.0.0.1';
const HTTP_CFG = {
  token: process.env.KIE_MCP_AUTH_TOKEN || '',
  allowedOrigins: csvEnv(process.env.KIE_MCP_ALLOWED_ORIGINS),
  allowedHosts: csvEnv(process.env.KIE_MCP_ALLOWED_HOSTS),
  loopbackOnly: isLoopbackHost(HTTP_HOST),
};

// Only stand up a transport when run as the entrypoint — importing this module
// (e.g. from unit tests) must not start a server. See issue #41.
if (isMainModule) {
if (httpFlag) {
  // HTTP Streamable mode — supports multiple concurrent sessions
  const sessions = new Map();

  if (!HTTP_CFG.token) {
    console.error('[kie-mcp] HTTP mode requires KIE_MCP_AUTH_TOKEN (clients send it as "Authorization: Bearer <token>").');
    console.error('[kie-mcp] Generate one with:  openssl rand -hex 32');
    process.exit(1);
  }

  const httpServer = createServer(async (req, res) => {
    // CORS only for explicitly allowed browser origins (never *).
    const origin = req.headers.origin;
    if (origin && HTTP_CFG.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-session-id, mcp-protocol-version');
      res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
    }

    // Host/Origin checks apply to everything, including preflight and /health.
    const hostOrOriginErr = checkHttpRequest(req.headers, HTTP_CFG, { skipAuth: true });
    if (hostOrOriginErr) {
      res.writeHead(hostOrOriginErr.status, { 'Content-Type': 'text/plain' });
      res.end(hostOrOriginErr.message);
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health check (unauthenticated; reveals only liveness + version)
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: SERVER_INFO.version }));
      return;
    }

    const authErr = checkHttpRequest(req.headers, HTTP_CFG);
    if (authErr) {
      res.writeHead(authErr.status, { 'Content-Type': 'text/plain', ...(authErr.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}) });
      res.end(authErr.message);
      return;
    }

    // Only handle /mcp path
    if (req.url !== '/mcp') {
      res.writeHead(404);
      res.end('Not found. Use /mcp for MCP protocol or /health for status.');
      return;
    }

    // Check for existing session
    const sessionId = req.headers['mcp-session-id'];
    if (sessionId && sessions.has(sessionId)) {
      const transport = sessions.get(sessionId);
      await transport.handleRequest(req, res);
      return;
    }

    // New session — create a fresh transport and Server instance
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, transport);
        console.error(`[kie-mcp] Session ${sid} initialized (${sessions.size} active)`);
      },
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) sessions.delete(sid);
      console.error(`[kie-mcp] Session ${sid} closed (${sessions.size} remaining)`);
    };

    // Each session gets its own Server instance with shared handler functions
    const sessionServer = createMcpServer();
    await sessionServer.connect(transport);
    await transport.handleRequest(req, res);
  });

  httpServer.listen(PORT, HTTP_HOST, () => {
    console.error(`[kie-mcp] HTTP Streamable MCP server running on http://${HTTP_HOST}:${PORT}/mcp (bearer token required)`);
    console.error(`[kie-mcp] Health check: http://${HTTP_HOST}:${PORT}/health`);
    if (!HTTP_CFG.loopbackOnly) console.error('[kie-mcp] ⚠️ Bound to a non-loopback address — reachable from the network. Keep KIE_MCP_AUTH_TOKEN secret.');
  });
} else {
  // Stdio mode — standard Claude Code local use
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
} // end isMainModule

// ─── Exports for tests (issue #41) ───
// Pure/near-pure helpers and the registries, importable without starting a
// server. Importing this module is side-effect-free except for creating the
// (gitignored) RAW_DIR.
export {
  summarizeSpend,
  buildSpeechInput,
  estimateCallCredits,
  spendGuard,
  camelToSnake,
  sunoMarketInput,
  normalizeSunoMarketRecord,
  checkHttpRequest,
  isPrivateIp,
  isPrivateUrl,
  sniffImageExt,
  sniffFileExt,
  fixMediaFilename,
  fixImageFilename,
  checkImageUrlType,
  renderProfileBrief,
  extractResultUrls,
  classifyKieCode,
  sanitizeFilename,
  normalizeBase64,
  resolveOutputDir,
  pollBudgetMs,
  validateModelOptions,
  getCostEstimate,
  formatCost,
  coerceDuration,
  sunoTrackName,
  isEntrypoint,
  collectUrls,
  normalizeTaskState,
  parseTaskLog,
  resolveVoice,
  PRICING,
  PRICING_ESTIMATED,
  PROMPT_CAPS,
  MODEL_REGISTRY,
  VIDEO_MODEL_REGISTRY,
  ELEVENLABS_VOICES,
  RAW_DIR,
};

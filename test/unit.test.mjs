// Unit tests for server.mjs's pure helpers (issue #41). No network, no server —
// these import the functions directly (the main-module guard makes that safe)
// and lock in the behavior that a string of bug-fix PRs accreted branches into:
// extractResultUrls result shapes, Suno take naming, error classification,
// filename/dir hygiene, poll budgets, prompt caps, and duration coercion.
//
// Run: npm test   (or: node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, rmSync } from 'node:fs';

import {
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
  PROMPT_CAPS,
  RAW_DIR,
  MODEL_REGISTRY,
  VIDEO_MODEL_REGISTRY,
} from '../server.mjs';

test('extractResultUrls — all known result shapes', async (t) => {
  await t.test('resultJson.resultUrls (market/veo)', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ resultUrls: ['a', 'b'] }) }), ['a', 'b']);
  });
  await t.test('resultJson.result_urls (gpt-4o snake_case)', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ result_urls: ['x'] }) }), ['x']);
  });
  await t.test('resultObject.mask_urls (omnihuman subject-detection)', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ resultObject: { mask_urls: ['m1', 'm2'] } }) }), ['m1', 'm2']);
  });
  await t.test('resultObject.url', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ resultObject: { url: 'u' } }) }), ['u']);
  });
  await t.test('resultImageUrl (flux kontext)', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ resultImageUrl: 'img' }) }), ['img']);
  });
  await t.test('bare-string resultJson that is a URL', () => {
    assert.deepEqual(extractResultUrls({ resultJson: 'https://x/y.png' }), ['https://x/y.png']);
  });
  await t.test('videoInfo.videoUrl (runway)', () => {
    assert.deepEqual(extractResultUrls({ videoInfo: { videoUrl: 'v' } }), ['v']);
  });
  await t.test('top-level resultUrls array', () => {
    assert.deepEqual(extractResultUrls({ resultUrls: ['r'] }), ['r']);
  });
  await t.test('deduplicates', () => {
    assert.deepEqual(extractResultUrls({ resultJson: JSON.stringify({ resultUrls: ['a', 'a'] }), url: 'a' }), ['a']);
  });
  await t.test('empty when nothing present', () => {
    assert.deepEqual(extractResultUrls({}), []);
  });
});

test('sunoTrackName — never collapses takes onto one path (issue #23)', () => {
  // filename WITH extension
  assert.equal(sunoTrackName('song.mp3', 0), 'song.mp3');
  assert.equal(sunoTrackName('song.mp3', 1), 'song-2.mp3');
  // filename WITHOUT extension — the original regression
  assert.equal(sunoTrackName('song', 0), 'song.mp3');
  assert.equal(sunoTrackName('song', 1), 'song-2.mp3');
  // different extension than the default is preserved
  assert.equal(sunoTrackName('clip.wav', 0, 'mp3'), 'clip.wav');
  assert.equal(sunoTrackName('clip.wav', 1, 'mp3'), 'clip-2.wav');
  // take 0 and take 1 must differ regardless of input shape
  for (const name of ['a', 'a.mp3', 'a.b.mp3', 'track.WAV']) {
    assert.notEqual(sunoTrackName(name, 0), sunoTrackName(name, 1), `takes differ for ${name}`);
  }
});

test('classifyKieCode — retryable vs fatal buckets (issue #25)', () => {
  assert.equal(classifyKieCode(429), 'retryable');
  assert.equal(classifyKieCode(455), 'retryable');
  assert.equal(classifyKieCode(500), 'retryable');
  assert.equal(classifyKieCode(500, 'server is busy, please try again later'), 'retryable');
  assert.equal(classifyKieCode(402), 'fatal-client');
  assert.equal(classifyKieCode(401), 'fatal-client');
  assert.equal(classifyKieCode(422), 'fatal-client');
  assert.equal(classifyKieCode(433), 'fatal-client');
  // kie overloads 500 for validation — message disambiguates
  assert.equal(classifyKieCode(500, 'This field is required'), 'fatal-client');
  assert.equal(classifyKieCode(500, 'resolution is not within the range of allowed options'), 'fatal-client');
  // unknown codes default retry-safe
  assert.equal(classifyKieCode(418), 'retryable');
});

test('sanitizeFilename — strips directory components / traversal (issue #24)', () => {
  assert.equal(sanitizeFilename('foo.png'), 'foo.png');
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('/abs/path/x.mp3'), 'x.mp3');
  assert.equal(sanitizeFilename('a/b/c.mp4'), 'c.mp4');
  assert.equal(sanitizeFilename(undefined), undefined);
  assert.equal(sanitizeFilename(null), null);
});

test('normalizeBase64 — cleans real-world dirty input, clear errors (issue #62)', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  // clean raw base64 passes through
  assert.equal(normalizeBase64(png).data, png);
  // data: URI → stripped, extension inferred
  const du = normalizeBase64('data:image/jpeg;base64,' + png);
  assert.equal(du.data, png);
  assert.equal(du.ext, 'jpg', 'jpeg → jpg');
  // whitespace/newlines (wrapped base64) are removed — the likely real fix
  assert.equal(normalizeBase64(png.slice(0, 40) + '\n' + png.slice(40)).data, png);
  assert.equal(normalizeBase64('  ' + png + '\r\n').data, png);
  // base64url → base64 (valid length)
  assert.equal(normalizeBase64('ab-_').data, 'ab+/', 'base64url -/_ converted to +/');
  // invalid character → actionable error, not passed to kie
  const badChar = normalizeBase64('abcd@@@@');
  assert.match(badChar.error || '', /invalid character/);
  // truncated (length not %4) → clear "truncated" error
  assert.match(normalizeBase64('abcde').error || '', /truncated|multiple of 4/);
  assert.match(normalizeBase64('').error || '', /empty/);
});

test('resolveOutputDir — absolute required, mkdir, default (issue #24)', () => {
  assert.equal(resolveOutputDir({}), RAW_DIR, 'defaults to RAW_DIR');
  assert.equal(resolveOutputDir(undefined), RAW_DIR);
  assert.throws(() => resolveOutputDir({ download_dir: 'relative/dir' }), /absolute/, 'relative rejected');
  const abs = join(tmpdir(), `kie-unit-${process.pid}-${Math.floor(process.hrtime()[1])}`);
  try {
    assert.equal(resolveOutputDir({ download_dir: abs }), abs);
    assert.ok(existsSync(abs), 'creates the directory');
  } finally {
    rmSync(abs, { recursive: true, force: true });
  }
});

test('pollBudgetMs — per-call > env > default precedence (issue #22)', () => {
  const saved = process.env.KIE_POLL_BUDGET_IMAGE;
  try {
    delete process.env.KIE_POLL_BUDGET_IMAGE;
    assert.equal(pollBudgetMs('image', {}), 600000, 'image default 600s');
    assert.equal(pollBudgetMs('video', {}), 900000, 'video default 900s');
    assert.equal(pollBudgetMs('speech', {}), 300000, 'speech default 300s');
    // per-call wins and is clamped to [30, 3600]
    assert.equal(pollBudgetMs('image', { max_wait_seconds: 120 }), 120000);
    assert.equal(pollBudgetMs('image', { max_wait_seconds: 5 }), 30000, 'clamped to 30s min');
    assert.equal(pollBudgetMs('image', { max_wait_seconds: 99999 }), 3600000, 'clamped to 3600s max');
    // env overrides default but not per-call
    process.env.KIE_POLL_BUDGET_IMAGE = '111';
    assert.equal(pollBudgetMs('image', {}), 111000, 'env override');
    assert.equal(pollBudgetMs('image', { max_wait_seconds: 60 }), 60000, 'per-call beats env');
  } finally {
    if (saved === undefined) delete process.env.KIE_POLL_BUDGET_IMAGE;
    else process.env.KIE_POLL_BUDGET_IMAGE = saved;
  }
});

test('coerceDuration — matches each spec type (issue #28)', () => {
  const strSpec = { type: 'string', enum: ['5', '10'] };
  const numSpec = { type: 'number', min: 3, max: 15 };
  assert.deepEqual(coerceDuration(strSpec, 5), { value: '5' }, 'number → string');
  assert.deepEqual(coerceDuration(numSpec, '5'), { value: 5 }, 'string → number');
  assert.deepEqual(coerceDuration(numSpec, 8), { value: 8 }, 'number stays number');
  assert.ok(coerceDuration(numSpec, 'abc').error, 'non-number → error for numeric spec');
  assert.deepEqual(coerceDuration(undefined, 5), { value: 5 }, 'no spec passes through');
  assert.deepEqual(coerceDuration(numSpec, undefined), { value: undefined }, 'undefined passes through');
  // enum of all-strings is treated as wanting strings even without type
  assert.deepEqual(coerceDuration({ enum: ['6', '10'] }, 6), { value: '6' });
});

test('validateModelOptions — prompt caps, aspect ratios, enums (issues #27, #4)', () => {
  // qwen2/text-to-image (image registry) caps at 800 via PROMPT_CAPS
  const qwen2 = MODEL_REGISTRY['qwen2/text-to-image'];
  assert.ok(qwen2, 'qwen2 entry exists');
  const overLimit = 'x'.repeat(900);
  const err = validateModelOptions(qwen2, { prompt: overLimit }, {}, 'qwen2/text-to-image');
  assert.match(err || '', /800/, 'flags the 800-char cap');
  // under limit passes
  assert.equal(validateModelOptions(qwen2, { prompt: 'short' }, {}, 'qwen2/text-to-image'), null);
  // aspect ratio not in the model's list
  const withAR = { aspectRatios: ['16:9', '1:1'], options: {} };
  assert.match(validateModelOptions(withAR, { aspect_ratio: '21:9' }, {}) || '', /aspect_ratio/);
  // option enum violation
  const withEnum = { options: { resolution: { type: 'string', enum: ['720p', '1080p'] } } };
  assert.match(validateModelOptions(withEnum, {}, { resolution: '480p' }) || '', /resolution/);
  // numeric min/max
  const withNum = { options: { duration: { type: 'number', min: 3, max: 15 } } };
  assert.match(validateModelOptions(withNum, {}, { duration: 99 }) || '', /above max/);
  assert.match(validateModelOptions(withNum, {}, { duration: 1 }) || '', /below min/);
});

test('PROMPT_CAPS — documented values are present and sane', () => {
  assert.equal(PROMPT_CAPS['qwen2/text-to-image'], 800);
  assert.equal(PROMPT_CAPS['bytedance/seedance-2'], 20000);
  assert.equal(PROMPT_CAPS['hailuo/02-text-to-video-pro'], 1500);
  for (const [slug, cap] of Object.entries(PROMPT_CAPS)) {
    assert.ok(Number.isInteger(cap) && cap > 0, `${slug} cap is a positive integer`);
  }
});

test('getCostEstimate — free, estimate label, per-second', () => {
  assert.equal(getCostEstimate('omnihuman-1-5/subject-detection'), 'free (0 credits)', 'zero-priced → free');
  assert.equal(getCostEstimate('does-not-exist'), null, 'unknown → null');
  assert.match(getCostEstimate('nano-banana-2'), /credits/, 'image flat rate');
  const est = getCostEstimate('happyhorse-1-1/text-to-video', 5);
  assert.match(est, /for 5s/, 'per-second includes duration');
  assert.match(est, /estimate/, 'PRICING_ESTIMATED entry is labeled');
});

test('formatCost — actual creditsConsumed beats estimate (issue #42)', () => {
  // actual present → uses it, tagged [actual]
  assert.match(formatCost('nano-banana-2', { creditsConsumed: 4 }), /^4 credits .* \[actual\]$/);
  // actual 0 (free) is still reported as actual, not skipped
  assert.match(formatCost('omnihuman-1-5/subject-detection', { creditsConsumed: 0 }), /^0 credits .* \[actual\]$/);
  // per-second actual differs from the default-config estimate — the #42 example
  // (seedance-2-mini 480p charged 38, table default is 720p at 20.5/s)
  const s = formatCost('bytedance/seedance-2-mini', { creditsConsumed: 38 }, 4);
  assert.match(s, /^38 credits .* \[actual\]$/);
  // no actual → falls back to the labeled estimate
  assert.match(formatCost('nano-banana-2', {}), /credits/);
  assert.match(formatCost('nano-banana-2', {}), /~/, 'estimate keeps the ~ prefix');
  // unknown model, no actual → 'unknown'
  assert.equal(formatCost('does-not-exist', {}), 'unknown');
});

test('formatCost — logs [pricing-drift] only when >25% off table (issue #42/#44)', () => {
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try {
    // nano-banana-2 table = 4; actual 4 → no drift
    formatCost('nano-banana-2', { creditsConsumed: 4 });
    // actual 8 vs table 4 → 100% drift → logged
    formatCost('nano-banana-2', { creditsConsumed: 8 });
  } finally {
    console.error = orig;
  }
  assert.equal(logs.filter((l) => l.includes('[pricing-drift]')).length, 1, 'exactly one drift log');
  assert.match(logs.find((l) => l.includes('[pricing-drift]')), /nano-banana-2/);
});

test('collectUrls — gathers http(s) URLs from nested records (issue #53)', () => {
  // WAV shape: single URL under response
  assert.deepEqual(collectUrls({ audioWavUrl: 'https://x/a.wav' }), ['https://x/a.wav']);
  // vocal-removal shape: top-level URLs + nested originData[].audio_url, nulls skipped
  const vr = {
    originUrl: null,
    vocalUrl: 'https://x/v.mp3',
    instrumentalUrl: 'https://x/i.mp3',
    drumsUrl: null,
    originData: [{ audio_url: 'https://x/v.mp3' }, { audio_url: 'https://x/i.mp3' }],
  };
  const urls = collectUrls(vr);
  assert.ok(urls.includes('https://x/v.mp3') && urls.includes('https://x/i.mp3'), 'finds both stems');
  assert.ok(!urls.includes(null), 'skips nulls');
  // non-URL strings ignored
  assert.deepEqual(collectUrls({ a: 'not a url', b: 42, c: 'ftp://x/y' }), []);
  assert.deepEqual(collectUrls(null), []);
});

test('extractResultUrls — specialized Suno record via response (issue #53)', () => {
  assert.deepEqual(extractResultUrls({ response: { audioWavUrl: 'https://x/a.wav' } }), ['https://x/a.wav']);
  // vocal-removal: dedupes the duplicated top-level + originData URLs
  const rec = { response: { vocalUrl: 'https://x/v.mp3', instrumentalUrl: 'https://x/i.mp3', originData: [{ audio_url: 'https://x/v.mp3' }] } };
  const out = extractResultUrls(rec);
  assert.equal(out.length, 2, 'two unique stems');
  // must NOT hijack a normal sunoData response
  assert.deepEqual(extractResultUrls({ response: { sunoData: [{ id: 1 }] } }), []);
});

test('normalizeTaskState — every record shape → one word (issue #53)', () => {
  assert.equal(normalizeTaskState({ state: 'success' }), 'success');
  assert.equal(normalizeTaskState({ status: 'SUCCESS' }), 'success');
  assert.equal(normalizeTaskState({ status: 'GENERATE_AUDIO_FAILED' }), 'fail');
  assert.equal(normalizeTaskState({ status: 'PENDING' }), 'generating');
  assert.equal(normalizeTaskState({ successFlag: 1 }), 'success', 'veo numeric');
  assert.equal(normalizeTaskState({ successFlag: 2 }), 'fail', 'veo numeric fail');
  assert.equal(normalizeTaskState({ successFlag: 'SUCCESS' }), 'success', 'specialized string');
  assert.equal(normalizeTaskState({ successFlag: 'PENDING' }), 'generating', 'specialized pending');
  assert.equal(normalizeTaskState({ errorCode: 'X' }), 'fail');
  // Voice API uses lowercase statuses (#20)
  assert.equal(normalizeTaskState({ status: 'success' }), 'success', 'voice lowercase success');
  assert.equal(normalizeTaskState({ status: 'processing_validate_fail' }), 'fail', 'voice fail variant');
  assert.equal(normalizeTaskState({ status: 'wait_validating' }), 'generating', 'voice mid-flow');
  assert.equal(normalizeTaskState({}), 'generating', 'unknown → generating');
});

test('isEntrypoint — resolves symlinks so npx/global bin still starts (down-bug regression)', async () => {
  const { pathToFileURL } = await import('node:url');
  const { symlinkSync, writeFileSync, rmSync, mkdtempSync } = await import('node:fs');
  const { join: pjoin } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'entrypoint-'));
  const real = pjoin(dir, 'server.mjs');
  const link = pjoin(dir, 'kie-mcp');   // like node_modules/.bin/kie-mcp
  const other = pjoin(dir, 'other.mjs');
  writeFileSync(real, '// x'); writeFileSync(other, '// y'); symlinkSync(real, link);
  try {
    const url = pathToFileURL(real).href;
    // launched directly
    assert.equal(isEntrypoint(real, url), true, 'direct path');
    // launched via the bin symlink (npx / global install) — the bug that made it "down"
    assert.equal(isEntrypoint(link, url), true, 'symlink path must still count as entrypoint');
    // a different file is NOT the entrypoint (imported-as-dependency case)
    assert.equal(isEntrypoint(other, url), false, 'different file');
    assert.equal(isEntrypoint(undefined, url), false, 'no argv[1]');
    // nonexistent argv falls back to string compare, doesn't throw
    assert.equal(isEntrypoint('/nope/x.mjs', url), false, 'nonexistent path safe');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTaskLog — dedupe by taskId (last wins), skip junk, cap (issue #43)', () => {
  const log = [
    JSON.stringify({ taskId: 'a', status: 'polling', filename: 'a.png' }),
    'not json — skip me',
    JSON.stringify({ taskId: 'b', status: 'polling' }),
    JSON.stringify({ taskId: 'a', status: 'downloaded', filename: 'a.png' }), // supersedes first 'a'
    '',
  ].join('\n');
  const out = parseTaskLog(log);
  assert.equal(out.length, 2, 'two distinct tasks');
  const a = out.find((e) => e.taskId === 'a');
  assert.equal(a.status, 'downloaded', 'last write for a taskId wins (terminal status)');
  // dedup keeps the LATEST position (chronological), so a moves after b
  assert.deepEqual(out.map((e) => e.taskId), ['b', 'a']);
  // cap keeps the most recent N
  const many = Array.from({ length: 50 }, (_, i) => JSON.stringify({ taskId: `t${i}` })).join('\n');
  const capped = parseTaskLog(many, 10);
  assert.equal(capped.length, 10);
  assert.equal(capped[capped.length - 1].taskId, 't49', 'keeps newest');
  assert.deepEqual(parseTaskLog(''), [], 'empty → empty');
});

test('resolveVoice — name/id acceptance + catalog on miss (issues #26, 4.0.5)', () => {
  const id = resolveVoice('Bella');
  assert.ok(typeof id === 'string' && id.length > 0, 'resolves a known name to an id');
  assert.equal(resolveVoice(id), id, 'passes through a valid id');
  assert.throws(() => resolveVoice('DefinitelyNotARealVoiceName'), /allowed voice set/, 'unknown throws with catalog');
});

test('Sept 2026 model pass — new entries build the documented inputs', async () => {
  const { MODEL_REGISTRY, VIDEO_MODEL_REGISTRY, PRICING } = await import('../server.mjs');
  const flare = MODEL_REGISTRY['gpt-image-2-5/flare-text-to-image'];
  assert.deepEqual(flare.buildInput('p', undefined, [], { resolution: '4K', background: 'transparent' }),
    { prompt: 'p', aspect_ratio: 'auto', resolution: '4K', background: 'transparent' });
  const sunI2I = MODEL_REGISTRY['gpt-image-2-5/sunburst-image-to-image'];
  assert.equal(sunI2I.apiModel, 'gpt-image-2-5-sunburst-image-to-image');
  assert.deepEqual(sunI2I.buildInput('p', '1:1', ['u'], {}).input_urls, ['u']);

  const qwen = MODEL_REGISTRY['qwen2-1/image-to-image'];
  const qi = qwen.buildInput('p', undefined, Array(12).fill('u'), { mask_url: 'm', resolution: '2K' });
  assert.equal(qi.image_urls.length, 10, 'caps refs at 10');
  assert.equal(qi.mask_url, 'm');
  assert.equal(qi.aspect_ratio, 'auto');

  const omni = VIDEO_MODEL_REGISTRY['gemini-omni/flash-1-1'];
  assert.equal(omni.apiModel, 'google/gemini-omni-flash-1-1');
  const ff = omni.buildInput('p', '9:16', [], { first_frame_url: 'a', last_frame_url: 'b', resolution: '360p' });
  assert.deepEqual([ff.first_frame_url, ff.last_frame_url, ff.resolution, ff.image_urls], ['a', 'b', '360p', undefined]);
  assert.throws(() => omni.buildInput('p', '16:9', ['img'], { first_frame_url: 'a' }), /cannot be combined/);
  assert.throws(() => omni.buildInput('p', '16:9', [], { last_frame_url: 'b' }), /requires first_frame_url/);

  for (const k of ['gpt-image-2-5/flare-text-to-image', 'qwen2-1/text-to-image', 'gemini-omni/flash-1-1', 'omnihuman-1-5/human-identification']) {
    assert.equal(typeof PRICING[k], 'number', `${k} priced`);
  }
  assert.equal(PRICING['minimax-h3/text-to-video'], 8, 'H3 price halved Sept 2026');
});

test('image format sniffing — upload names follow the bytes, not the extension', async () => {
  const { sniffImageExt, fixImageFilename } = await import('../server.mjs');
  const pad = (arr) => Buffer.concat([Buffer.from(arr), Buffer.alloc(16)]);
  const jpg = pad([0xff, 0xd8, 0xff, 0xe0]);
  const png = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
  assert.equal(sniffImageExt(jpg), 'jpg');
  assert.equal(sniffImageExt(png), 'png');
  assert.equal(sniffImageExt(webp), 'webp');
  assert.equal(sniffImageExt(Buffer.from('not an image at all')), null);
  // the reported bug: JPEG bytes under a .png name
  assert.deepEqual(fixImageFilename('maria-retail-1.png', jpg), { name: 'maria-retail-1.jpg', renamedFrom: 'maria-retail-1.png' });
  assert.deepEqual(fixImageFilename('photo.jpeg', jpg), { name: 'photo.jpeg' }, 'jpeg ≡ jpg');
  assert.deepEqual(fixImageFilename('a.png', png), { name: 'a.png' });
  assert.deepEqual(fixImageFilename('noext', png), { name: 'noext.png', renamedFrom: 'noext' });
  assert.deepEqual(fixImageFilename('clip.mp4', Buffer.alloc(32)), { name: 'clip.mp4' }, 'non-images untouched');
});

test('media sniffing — saved results keep their real format (download side)', async () => {
  const { sniffFileExt, fixMediaFilename } = await import('../server.mjs');
  const b = (...parts) => Buffer.concat([...parts.map((x) => (typeof x === 'string' ? Buffer.from(x, 'latin1') : Buffer.from(x))), Buffer.alloc(16)]);
  assert.equal(sniffFileExt(b([0, 0, 0, 0x20], 'ftypisom')), 'mp4');
  assert.equal(sniffFileExt(b([0, 0, 0, 0x14], 'ftypqt  ')), 'mov');
  assert.equal(sniffFileExt(b([0, 0, 0, 0x20], 'ftypM4A ')), 'm4a');
  assert.equal(sniffFileExt(b('RIFF', [0, 0, 0, 0], 'WAVEfmt ')), 'wav');
  assert.equal(sniffFileExt(b('ID3', [4, 0, 0])), 'mp3');
  assert.equal(sniffFileExt(b([0xff, 0xfb, 0x90, 0x64])), 'mp3', 'bare MPEG-1 layer III frame');
  assert.equal(sniffFileExt(b([0xff, 0xf1, 0x50, 0x80])), 'aac', 'AAC ADTS is not mp3');
  assert.equal(sniffFileExt(b('%PDF-1.7')), 'pdf');
  assert.equal(sniffFileExt(b('OggS', [0, 2])), 'ogg');
  assert.equal(sniffFileExt(b([0x1a, 0x45, 0xdf, 0xa3])), 'webm');
  assert.equal(sniffFileExt(b('-----BEGIN OPENSSH PRIVATE KEY-----')), null, 'secrets are not media');
  assert.equal(sniffFileExt(b('KIE_API_KEY=abc123')), null, '.env is not media');
  assert.equal(sniffFileExt(b('MThd', [0, 0, 0, 6])), 'mid');
  // the reported bug: Seedream JPEG saved under the requested .png name
  const jpg = b([0xff, 0xd8, 0xff, 0xe0]);
  assert.deepEqual(fixMediaFilename('maria-retail-1.png', jpg), { name: 'maria-retail-1.jpg', renamedFrom: 'maria-retail-1.png' });
  // container aliases are not renamed
  assert.deepEqual(fixMediaFilename('clip.mov', b([0, 0, 0, 0x20], 'ftypisom')), { name: 'clip.mov' });
  assert.deepEqual(fixMediaFilename('voice.mp3', b('RIFF', [0, 0, 0, 0], 'WAVEfmt ')), { name: 'voice.wav', renamedFrom: 'voice.mp3' });
});

test('HTTP mode guards — token, Origin allowlist, Host (DNS rebinding) (5.2.2)', async () => {
  const { checkHttpRequest } = await import('../server.mjs');
  const cfg = { token: 's3cret-token', allowedOrigins: ['https://app.example'], allowedHosts: [], loopbackOnly: true };
  const ok = { host: '127.0.0.1:3100', authorization: 'Bearer s3cret-token' };
  assert.equal(checkHttpRequest(ok, cfg), null, 'valid token on loopback');
  assert.equal(checkHttpRequest({ ...ok, host: 'localhost:3100' }, cfg), null);
  assert.equal(checkHttpRequest({ host: '127.0.0.1:3100' }, cfg)?.status, 401, 'no token');
  assert.equal(checkHttpRequest({ ...ok, authorization: 'Bearer wrong' }, cfg)?.status, 401, 'wrong token');
  assert.equal(checkHttpRequest({ ...ok, authorization: 'Bearer s3cret-toke' }, cfg)?.status, 401, 'prefix of token');
  assert.equal(checkHttpRequest({ ...ok, origin: 'https://evil.example' }, cfg)?.status, 403, 'foreign browser origin');
  assert.equal(checkHttpRequest({ ...ok, origin: 'https://app.example' }, cfg), null, 'allowlisted origin');
  assert.equal(checkHttpRequest({ ...ok, host: 'attacker.example' }, cfg)?.status, 403, 'DNS-rebinding Host on loopback');
  assert.equal(checkHttpRequest({ host: 'attacker.example' }, cfg, { skipAuth: true })?.status, 403, 'host check runs even without auth');
  assert.equal(checkHttpRequest({ ...ok, host: 'my.tunnel.dev' }, { ...cfg, allowedHosts: ['my.tunnel.dev'] }), null, 'allowlisted tunnel host');
  assert.equal(checkHttpRequest({ ...ok, host: 'anything.example' }, { ...cfg, loopbackOnly: false }), null, 'non-loopback bind relies on the token');
  assert.equal(checkHttpRequest(ok, { ...cfg, token: '' })?.status, 401, 'empty configured token never matches');
});

test('SSRF guard — private, loopback, link-local and metadata addresses (5.2.2)', async () => {
  const { isPrivateIp, isPrivateUrl } = await import('../server.mjs');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111']) assert.equal(isPrivateIp(ip), false, ip);
  assert.equal(await isPrivateUrl('http://169.254.169.254/latest/meta-data/'), true);
  assert.equal(await isPrivateUrl('http://localhost:8080/x.png'), true);
  assert.equal(await isPrivateUrl('http://[::1]/x.png'), true);
  assert.equal(await isPrivateUrl('file:///etc/passwd'), true, 'non-http schemes');
  assert.equal(await isPrivateUrl('not a url'), true);
  assert.equal(await isPrivateUrl('https://8.8.8.8/x.png'), false, 'public IP literal (no DNS needed)');
});

test('v5.4.0 — Seedream 5.0 Flash entries and pricing', async () => {
  const { MODEL_REGISTRY, PRICING } = await import('../server.mjs');
  const t2i = MODEL_REGISTRY['seedream/5-flash-text-to-image'];
  assert.deepEqual(t2i.buildInput('p', '21:9', [], { size: '2K' }), { prompt: 'p', aspect_ratio: '21:9', size: '2K', output_format: 'png' });
  const i2i = MODEL_REGISTRY['seedream/5-flash-image-to-image'];
  assert.equal(i2i.buildInput('p', undefined, Array(12).fill('u'), {}).image_urls.length, 10, 'caps refs at 10');
  for (const k of ['seedream/5-flash-text-to-image', 'seedream/5-flash-image-to-image', 'seedream/5-flash-layer-decomposition']) assert.equal(PRICING[k], 3.24, k);
});

test('Suno market migration — request translation and result adapter (Oct 2026)', async () => {
  const { camelToSnake, sunoMarketInput, normalizeSunoMarketRecord, extractResultUrls } = await import('../server.mjs');
  assert.equal(camelToSnake('customMode'), 'custom_mode');
  assert.equal(camelToSnake('infillStartS'), 'infill_start_s');
  assert.equal(camelToSnake('audioId'), 'audio_id');
  assert.equal(camelToSnake('domainName'), 'domain_name');
  assert.deepEqual(
    sunoMarketInput({ prompt: 'p', customMode: true, negativeTags: 'x', callBackUrl: 'cb', defaultParamFlag: true, vocalStart: 1, title: undefined, uploadUrl: 'u' }),
    { prompt: 'p', custom_mode: true, negative_tags: 'x', upload_url: 'u' },
    'legacy-only fields and undefined values are dropped');
  // live shape captured 2026-10-05 (ai-music-api/generate)
  const gen = { state: 'success', creditsConsumed: 12, resultJson: JSON.stringify({ code: 200, data: [
    { id: 'a1', audio_url: 'https://x/a1.mp3', stream_audio_url: 'https://s/a1', image_url: 'https://i/a1.jpg', title: 'T', tags: 'pop', duration: 28.6, model_name: 'chirp-hawk' },
    { id: 'a2', audio_url: 'https://x/a2.mp3', stream_audio_url: 'https://s/a2', image_url: 'https://i/a2.jpg', title: 'T', tags: 'pop', duration: 30 },
  ], task_id: 't' }) };
  const n = normalizeSunoMarketRecord(gen);
  assert.equal(n.status, 'SUCCESS');
  assert.deepEqual(n.sunoData.map((t) => [t.id, t.audioUrl, t.imageUrl]), [['a1', 'https://x/a1.mp3', 'https://i/a1.jpg'], ['a2', 'https://x/a2.mp3', 'https://i/a2.jpg']]);
  assert.deepEqual(extractResultUrls(gen), ['https://x/a1.mp3', 'https://x/a2.mp3'], 'download_result takes audio only — no cover images or stream URLs');
  // lyrics + cover-generate shapes
  assert.equal(normalizeSunoMarketRecord({ resultJson: JSON.stringify({ resultObject: { lyricsData: [{ text: '[Verse] hi' }] } }) }).sunoData[0].text, '[Verse] hi');
  assert.deepEqual(normalizeSunoMarketRecord({ resultJson: JSON.stringify({ resultUrls: ['https://c/1.png'] }) }).images, ['https://c/1.png']);
});

test('Nano Banana 2.1 entry and NB2 repricing (Oct 2026)', async () => {
  const { MODEL_REGISTRY, PRICING } = await import('../server.mjs');
  const nb21 = MODEL_REGISTRY['nano-banana-2-1'];
  assert.equal(nb21.apiModel, 'nano-banana-2-1');
  assert.deepEqual(nb21.buildInput('p', '1:8', Array(12).fill('u'), { resolution: '2K' }),
    { prompt: 'p', aspect_ratio: '1:8', resolution: '2K', output_format: 'jpg', image_input: Array(10).fill('u') });
  assert.equal(PRICING['nano-banana-2-1'], 4);
  assert.equal(PRICING['nano-banana-2'], 8, 'kie doubled NB2 in Oct 2026');
  assert.ok(MODEL_REGISTRY['nano-banana-2'].aspectRatios.includes('8:1'));
});

test('Vidu Q4 + Seedance 2.5 draft pipeline entries (Oct 2026)', async () => {
  const { VIDEO_MODEL_REGISTRY: V, PRICING } = await import('../server.mjs');
  assert.deepEqual(V['vidu-q4/image-to-video'].buildInput('p', undefined, ['i'], { duration: 3, resolution: '540p' }),
    { prompt: 'p', image_url: 'i', duration: 3, resolution: '540p' });
  const r2v = V['vidu-q4/reference-to-video'].buildInput('p', '9:16', Array(20).fill('u'), { reference_audio_urls: ['a', 'b', 'c', 'd'] });
  assert.equal(r2v.reference_image_urls.length, 15);
  assert.equal(r2v.reference_audio_urls.length, 3);
  const sd = V['bytedance/seedance-2-5'];
  assert.equal(sd.buildInput('p', '16:9', [], { draft: true }).resolution, '480p', 'draft forces 480p');
  assert.throws(() => sd.buildInput('p', '16:9', [], { draft: true, resolution: '1080p' }), /480p only/);
  assert.equal(sd.buildInput('p', '16:9', [], { resolution: '1080p', generate_audio: false }).generate_audio, false, 'explicit audio off is sent (kie default is on)');
  assert.throws(() => V['bytedance/seedance-2-5-draft'].buildInput('x', undefined, [], {}), /draft_task_id/);
  assert.deepEqual(V['bytedance/seedance-2-5-draft'].buildInput('x', undefined, [], { draft_task_id: 't' }), { draft_task_id: 't', resolution: '1080p', output_format: 'mp4' }, 'output_format is required in practice');
  assert.equal(PRICING['vidu-q4/image-to-video'], 15.2);
});

test('spending guard — tiered estimates, estimate_only, max_credits (v5.8.0)', async () => {
  const { estimateCallCredits, spendGuard } = await import('../server.mjs');
  assert.equal(estimateCallCredits('generate_image', { model: 'nano-banana-2', model_options: { resolution: '4K' } }).credits, 18);
  assert.equal(estimateCallCredits('generate_image', { model: 'nano-banana-2-1' }).credits, 4, 'flat default tier');
  assert.equal(estimateCallCredits('generate_video', { model: 'vidu-q4/image-to-video', model_options: { resolution: '1080p', duration: 5 } }).credits, 96);
  assert.equal(estimateCallCredits('generate_video', { model: 'bytedance/seedance-2-5', model_options: { draft: true, duration: 4 } }).credits, 112, 'draft forces the 480p rate');
  assert.equal(estimateCallCredits('generate_video', { model: 'bytedance/seedance-2-5', model_options: { resolution: '1080p', duration: 4 } }).credits, 632);
  const layers = estimateCallCredits('seedream_layer_decompose', { tier: 'flash', image_url: 'u' });
  assert.equal(layers.uncertain, true);
  assert.equal(layers.credits, 38.88, 'prompt-less flash split assumes ~12 layers');
  assert.equal(estimateCallCredits('generate_music', { prompt: 'x' }).credits, 12);
  assert.equal(estimateCallCredits('separate_vocals', { type: 'split_stem' }).credits, 50);
  assert.equal(estimateCallCredits('grok_segment_map', {}), null, 'free tool → no estimate');

  const est = spendGuard('generate_video', { model: 'bytedance/seedance-2-5', model_options: { resolution: '1080p', duration: 4 }, estimate_only: true });
  assert.match(est.content[0].text, /632 credits/);
  assert.match(est.content[0].text, /Nothing was submitted/);
  const refused = spendGuard('generate_video', { model: 'bytedance/seedance-2-5', model_options: { resolution: '1080p', duration: 4 }, max_credits: 200 });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /exceeds max_credits=200/);
  assert.equal(spendGuard('generate_image', { model: 'nano-banana-2-1', max_credits: 10 }), null, 'under the cap → proceed');
  assert.equal(spendGuard('generate_image', { model: 'nano-banana-2-1' }), null, 'no guard params → proceed');
  assert.equal(spendGuard('list_models', { estimate_only: true }), null, 'non-paid tools are never guarded');
});

test('summarizeSpend — actual vs estimated vs failed, windows, grouping (v5.8.0)', async () => {
  const { summarizeSpend } = await import('../server.mjs');
  const now = Date.parse('2026-10-14T12:00:00Z');
  const entries = [
    { taskId: 'a', model: 'nano-banana-2', createdAt: '2026-10-14T10:00:00Z', status: 'downloaded', credits: 8 },
    { taskId: 'b', model: 'nano-banana-2', createdAt: '2026-10-13T10:00:00Z', status: 'downloaded' },          // no actual → PRICING est. (8)
    { taskId: 'c', model: 'vidu-q4/reference-to-video', createdAt: '2026-10-14T09:00:00Z', status: 'success', credits: 21.6 },
    { taskId: 'd', model: 'nano-banana-2', createdAt: '2026-10-14T08:00:00Z', status: 'failed' },             // refunded → not counted
    { taskId: 'e', model: 'nano-banana-2', createdAt: '2026-09-01T08:00:00Z', status: 'downloaded', credits: 4 }, // outside 7-day window
    { taskId: 'f', model: 'some/unknown-model', createdAt: '2026-10-14T07:00:00Z', status: 'downloaded' },
    { taskId: 'g', model: 'suno/lyrics', createdAt: '2026-10-14T06:00:00Z', status: 'success' },  // alias → suno/generate-lyrics (0.4)
    { taskId: 'h', model: 'suno-V5', createdAt: '2026-10-14T05:00:00Z', status: 'downloaded' },   // alias → suno-music (12)
  ];
  const s = summarizeSpend(entries, { days: 7, now });
  assert.equal(s.totals.actual, 29.6);
  assert.equal(s.totals.estimated, 20.4, 'NB2 8 + suno lyrics 0.4 + suno music 12 via aliases');
  assert.equal(s.totals.failed, 1);
  assert.equal(s.totals.unpriced, 1);
  assert.equal(s.rows[0].key, 'vidu-q4/reference-to-video', 'sorted by spend');
  const byDay = summarizeSpend(entries, { days: 7, now, groupBy: 'day' });
  assert.deepEqual(byDay.rows.map((r) => r.key).sort(), ['2026-10-13', '2026-10-14']);
});

test('FLUX 3 Klein entries and tiered pricing (Oct 2026, #121)', async () => {
  const { MODEL_REGISTRY, PRICING, estimateCallCredits } = await import('../server.mjs');
  const t2i = MODEL_REGISTRY['flux-3/klein-text-to-image'];
  assert.deepEqual(t2i.buildInput('p', '21:9', [], { resolution: '2K', enhance_prompt: false }),
    { prompt: 'p', aspect_ratio: '21:9', resolution: '2K', output_format: 'png', enhance_prompt: false });
  const edit = MODEL_REGISTRY['flux-3/klein-edit-image'];
  assert.ok(edit.requiresImage);
  assert.deepEqual(edit.buildInput('p', undefined, Array(12).fill('u'), { seed: 7 }),
    { prompt: 'p', image_urls: Array(10).fill('u'), aspect_ratio: 'auto', resolution: '1K', output_format: 'png', seed: 7 });
  assert.equal(PRICING['flux-3/klein-text-to-image'], 1.6);
  assert.equal(estimateCallCredits('generate_image', { model: 'flux-3/klein-edit-image', model_options: { resolution: '4K' } }).credits, 6.5);
});

test('v5.10.0 — Kling 4.0, PixVerse V6 Max, OmniHuman 2.0 entries + estimates', async () => {
  const { VIDEO_MODEL_REGISTRY: V, estimateCallCredits } = await import('../server.mjs');
  const r2v = V['kling-4/reference-to-video'];
  const el = { name: 'Hero', image_urls: ['a', 'b'] };
  const i = r2v.buildInput('@Hero waves to @Narrator', undefined, ['x'], { elements: [el], voices: [{ name: 'Narrator', audio_url: 'v' }], duration: 10 });
  assert.deepEqual([i.aspect_ratio, i.duration, i.image_urls, i.elements.length, i.voices.length], ['auto', 10, ['x'], 1, 1]);
  assert.throws(() => r2v.buildInput('p', 'auto', [], { elements: [{ name: 'image_1', image_urls: ['a', 'b'] }] }), /invalid element\/voice name/);
  assert.throws(() => r2v.buildInput('p', 'auto', [], { elements: [el], voices: [{ name: 'hero', audio_url: 'v' }] }), /duplicate name/);
  assert.throws(() => r2v.buildInput('p', 'auto', [], { elements: [{ name: 'X', image_urls: ['a'] }] }), /2-4 image_urls/);
  assert.throws(() => r2v.buildInput('p', 'auto', [], { elements: [{ name: 'X', image_urls: ['a', 'b'], video_url: 'v' }] }), /EITHER/);
  assert.throws(() => r2v.buildInput('p', 'auto', [], { video_urls: ['1', '2', '3', '4', '5'], elements: [{ name: 'V', video_url: 'v' }] }), /total ≤ 5/);

  const kf = V['kling-4/keyframe-to-video'].buildInput('p', '16:9', ['f', 'k1', 'k2', 'l'], {});
  assert.deepEqual([kf.first_frame_url, kf.keyframe_urls, kf.last_frame_url], ['f', ['k1', 'k2'], 'l'], 'image_urls → first, middle, last');
  assert.deepEqual(V['kling-4/keyframe-to-video'].buildInput('p', 'auto', ['only'], {}).last_frame_url, undefined, 'single image = first frame only');

  assert.deepEqual(V['pixverse-v6-max/image-to-video'].buildInput('p', undefined, ['a', 'b'], { quality: '360p', duration: 1 }), { prompt: 'p', image_urls: ['a'], quality: '360p', duration: 1 });
  const oh = V['omnihuman-2-0'].buildInput('wave', undefined, ['img'], { audio_url: 'a.mp3' });
  assert.equal(oh.enable_watermark, false, 'watermark off unless asked (kie default is on)');
  assert.throws(() => V['omnihuman-2-0'].buildInput('p', undefined, ['img'], {}), /audio_url/);

  const est = (model, model_options) => estimateCallCredits('generate_video', { model, model_options });
  assert.equal(est('kling-4/reference-to-video', { resolution: '1080p', duration: 10 }).credits, 425);
  assert.equal(est('kling-4/reference-to-video', { video_urls: ['v'], duration: 5 }).credits, 170, 'with video input: 17 cr/s × (out + in)');
  assert.equal(est('pixverse-v6-max/text-to-video', { quality: '1080p', generate_audio_switch: true, duration: 5 }).credits, 112);
  assert.equal(est('pixverse-v6-max/text-to-video', { duration: 5 }).credits, 44, '720p no-audio default');
  assert.equal(est('omnihuman-2-0', { audio_duration: 60 }).credits, 840);
  assert.equal(est('omnihuman-2-0', {}).uncertain, true, 'unknown audio length → flagged');
  assert.equal(V['seedance/text-to-video'], undefined, 'Seedance 1.5 Pro retired upstream (410) — removed');
});

test('v5.11.0 — GPT Image 2.6, Kling 4.0 Flash, Nemotron transcribe', async () => {
  const { MODEL_REGISTRY: I, VIDEO_MODEL_REGISTRY: V, estimateCallCredits, spendGuard } = await import('../server.mjs');
  assert.deepEqual(I['gpt-image-2-6/flare-image-to-image'].buildInput('p', '3:1', Array(20).fill('u'), { output_format: 'webp' }),
    { prompt: 'p', input_urls: Array(16).fill('u'), aspect_ratio: '3:1', resolution: '1K', output_format: 'webp' });
  const eco = I['gpt-image-2-6/economy-text-to-image'];
  assert.deepEqual(eco.buildInput('p', undefined, [], { output_format: 'gif', frame_count: '9' }), { prompt: 'p', aspect_ratio: 'auto', output_format: 'gif', frame_count: '9' });
  assert.throws(() => eco.buildInput('p', undefined, [], { frame_count: '9' }), /need output_format="gif"/);
  assert.equal(estimateCallCredits('generate_image', { model: 'gpt-image-2-6/flare-text-to-image', model_options: { resolution: '4K' } }).credits, 17.6);
  assert.equal(estimateCallCredits('generate_image', { model: 'gpt-image-2-6/economy-text-to-image' }).credits, 5);

  const flash = V['kling-4-flash/reference-to-video'];
  const fi = flash.buildInput('@Hero runs', undefined, ['x'], { elements: [{ name: 'Hero', image_urls: ['a', 'b'], type: 'image' }] });
  assert.equal(fi.resolution, '720p');
  assert.equal(fi.elements[0].type, 'image');
  assert.throws(() => flash.buildInput('p', undefined, [], { voices: [{ name: 'N', audio_url: 'a' }] }), /standalone voices are not supported/);
  assert.throws(() => flash.buildInput('p', undefined, [], { duration: 25 }), /3-20s/);
  assert.throws(() => V['kling-4/reference-to-video'].buildInput('p', undefined, [], { duration: 31 }), /3-30s/);
  assert.deepEqual(V['kling-4-flash/image-to-video'].buildInput('p', undefined, ['f'], { duration: 4 }), { prompt: 'p', first_frame_url: 'f', duration: 4, resolution: '720p', aspect_ratio: '16:9' });
  assert.equal(estimateCallCredits('generate_video', { model: 'kling-4-flash/reference-to-video', model_options: { duration: 10 } }).credits, 170);

  const stt = estimateCallCredits('speech_to_text', { audio_url: 'a', audio_minutes: 10 });
  assert.equal(stt.credits, 3, 'Nemotron: 0.3 cr per minute');
  assert.equal(spendGuard('speech_to_text', { audio_url: 'a', estimate_only: true }).content[0].text.includes('0.3 cr per minute'), true);
});

test('v5.12.0 — Seedream 5.5, MiniMax H3 Image, Omni 1.2 Flash, Seedance 2.5 Flash, upscalers, Suno Speech, Kling re-pricing', async () => {
  const { MODEL_REGISTRY: I, VIDEO_MODEL_REGISTRY: V, PRICING: P, estimateCallCredits, spendGuard, buildSpeechInput } = await import('../server.mjs');
  const { AUDIO_TOOLS_REGISTRY: A } = await import('../data/registry-audio.mjs');
  const est = (name, args) => estimateCallCredits(name, args);

  // Seedream 5.5 — 2K default, per-input billing on edits
  assert.deepEqual(I['seedream/5-5-text-to-image'].buildInput('p', '21:9', [], { background: 'transparent' }),
    { prompt: 'p', aspect_ratio: '21:9', size: '2K', output_format: 'png', background: 'transparent' });
  assert.throws(() => I['seedream/5-5-text-to-image'].buildInput('p', '1:1', [], { background: 'transparent', output_format: 'jpeg' }), /needs output_format="png"/);
  assert.equal(I['seedream/5-5-image-to-image'].buildInput('p', 'auto', Array(12).fill('u'), {}).image_urls.length, 10);
  assert.equal(est('generate_image', { model: 'seedream/5-5-text-to-image' }).credits, 6.3);
  assert.equal(est('generate_image', { model: 'seedream/5-5-text-to-image', model_options: { size: '1K' } }).credits, 3.6);
  assert.equal(est('generate_image', { model: 'seedream/5-5-image-to-image', image_urls: ['a'] }).credits, 7.74, 'kie\'s own example: 2K edit of one image');
  assert.equal(est('generate_image', { model: 'seedream/5-5-image-to-image', image_urls: ['a', 'b'] }).credits, 9.18);
  assert.equal(est('seedream_layer_decompose', { tier: '5.5', size: '1K', prompt: 'x', max_images: 4 }).credits, 12.24, '3 layers × 3.6 + 1.44');
  assert.equal(est('seedream_layer_decompose', { tier: '5.5', max_images: 4 }).credits, 26.64, 'auto bills at 2K: 4 × 6.3 + 1.44');
  assert.equal(est('seedream_layer_decompose', { tier: 'flash', prompt: 'x' }).credits, 9.72, 'older tiers unchanged');

  // MiniMax H3 Image — tier OR exact size, never both
  const h3 = I['minimax-h3/text-to-image'];
  assert.deepEqual(h3.buildInput('p', '5:4', [], {}), { prompt: 'p', aspect_ratio: '5:4', resolution: '2K' });
  assert.deepEqual(h3.buildInput('p', '2:3', [], { width: 1920, height: 1080, seed: 7 }), { prompt: 'p', width: 1920, height: 1080, seed: 7 }, 'custom size drops aspect_ratio + resolution');
  assert.throws(() => h3.buildInput('p', '1:1', [], { width: 1920 }), /set together/);
  assert.throws(() => h3.buildInput('p', '1:1', [], { width: 1920, height: 1080, resolution: '4K' }), /not both/);
  assert.throws(() => h3.buildInput('p', '1:1', [], { width: 500, height: 500 }), /655,360/);
  assert.throws(() => h3.buildInput('p', '1:1', [], { width: 4000, height: 1000 }), /between 1:3 and 3:1/);
  assert.equal(I['minimax-h3/image-edit'].buildInput('p', 'auto', Array(20).fill('u'), {}).image_urls.length, 16);
  assert.equal(est('generate_image', { model: 'minimax-h3/text-to-image' }).credits, 1.8);
  assert.equal(est('generate_image', { model: 'minimax-h3/text-to-image', model_options: { resolution: '4K' } }).credits, 5.5);
  assert.equal(est('generate_image', { model: 'minimax-h3/text-to-image', model_options: { width: 4000, height: 3000 } }).credits, 5.5, '12 MP custom size → 4K tier');
  assert.equal(est('generate_image', { model: 'minimax-h3/image-edit', image_urls: ['a', 'b'] }).credits, 2.8, '1.8 + 2 × 0.5');

  // Gemini Omni 1.2 Flash — integer duration, 4 exclusive modes
  const omni = V['gemini-omni/flash-1-2'];
  assert.equal(omni.apiModel, 'google/gemini-omni-flash-1-2');
  assert.deepEqual(omni.buildInput('p', '9:16', ['a', 'b'], { duration: 12, character_ids: ['c1'], seed: 12345 }),
    { prompt: 'p', aspect_ratio: '9:16', resolution: '720p', image_urls: ['a', 'b'], character_ids: ['c1'], duration: 12, seeds: 12345 });
  const edit = omni.buildInput('p', '16:9', [], { video_list: [{ url: 'v.mp4' }] });
  assert.deepEqual(edit.video_list, ['v.mp4'], '1.1-style {url} objects become plain URLs');
  assert.equal('duration' in edit, false, 'video edit sends no duration');
  assert.equal(omni.buildInput('p', '16:9', [], { first_frame_url: 'f', last_frame_url: 'l', duration: 10 }).last_frame_url, 'l');
  assert.throws(() => omni.buildInput('p', '16:9', [], { first_frame_url: 'f', last_frame_url: 'l', duration: 12 }), /3-10s/);
  assert.throws(() => omni.buildInput('p', '16:9', [], { last_frame_url: 'l' }), /requires first_frame_url/);
  assert.throws(() => omni.buildInput('p', '16:9', ['a'], { first_frame_url: 'f' }), /cannot be combined/);
  assert.throws(() => omni.buildInput('p', '16:9', Array(6).fill('u'), { video_list: ['v'] }), /quota exceeded/);
  assert.throws(() => omni.buildInput('p', '16:9', Array(7).fill('u'), {}), /quota exceeded/);
  assert.throws(() => omni.buildInput('p', '16:9', [], { audio_ids: ['a'] }), /not supported by Omni 1.2/);
  assert.equal(est('generate_video', { model: 'gemini-omni/flash-1-2' }).credits, 72, '9 cr/s × 8s');
  assert.equal(est('generate_video', { model: 'gemini-omni/flash-1-2', model_options: { resolution: '4k', duration: 3 } }).credits, 66);
  const ext = V['gemini-omni/flash-1-2-extend'];
  assert.deepEqual(ext.buildInput('next', undefined, ['r'], { task_id: 't', duration: 4 }), { task_id: 't', prompt: 'next', duration: 4, image_urls: ['r'] });
  assert.throws(() => ext.buildInput('next', undefined, [], {}), /task_id/);
  assert.equal(est('generate_video', { model: 'gemini-omni/flash-1-2-extend', model_options: { task_id: 't', duration: 10 } }).credits, 90);

  // Seedance 2.5 Flash — frames vs references, edit/extend rules
  const sf = V['bytedance/seedance-2-5-flash'];
  assert.deepEqual(sf.buildInput('p', '16:9', [], {}), { prompt: 'p', aspect_ratio: '16:9', duration: 5, resolution: '720p' });
  const frames = sf.buildInput('p', '16:9', ['f', 'l'], { resolution: '480p' });
  assert.deepEqual([frames.first_frame_url, frames.last_frame_url, frames.aspect_ratio], ['f', 'l', 'adaptive'], 'frame modes only support adaptive');
  const ed = sf.buildInput('p', '16:9', [], { reference_video_urls: ['v'], omni_reference_task_type: 'edit', duration: 8 });
  assert.deepEqual([ed.duration, ed.aspect_ratio, ed.first_frame_url], [-1, 'adaptive', undefined]);
  assert.equal(sf.buildInput('p', '16:9', ['ignored'], { reference_audio_urls: ['a'] }).first_frame_url, undefined, 'image_urls are not a first frame in reference mode');
  assert.throws(() => sf.buildInput('p', '16:9', [], { first_frame_url: 'f', reference_image_urls: ['r'] }), /separate modes/);
  assert.throws(() => sf.buildInput('p', '16:9', [], { omni_reference_task_type: 'reference' }), /only applies with reference/);
  assert.throws(() => sf.buildInput('p', '16:9', [], { reference_image_urls: ['r'], omni_reference_task_type: 'extend' }), /needs reference_video_urls/);
  assert.throws(() => sf.buildInput('p', '16:9', [], { duration: 2 }), /4-30s/);
  assert.equal(est('generate_video', { model: 'bytedance/seedance-2-5-flash', model_options: { duration: 10 } }).credits, 410);
  assert.equal(est('generate_video', { model: 'bytedance/seedance-2-5-flash', model_options: { resolution: '480p', duration: 4 } }).credits, 74);
  assert.equal(est('generate_video', { model: 'bytedance/seedance-2-5-flash', model_options: { duration: 5, reference_video_urls: ['v'] } }).credits, 255, '25.5 × (5 out + ~5 in)');

  // Upscalers + Suno Speech tools
  assert.equal(est('upscale_image', { image_url: 'u' }).credits, 1.5);
  assert.equal(est('upscale_image', { image_url: 'u', upscale_factor: '8' }).credits, 12);
  assert.equal(est('upscale_video', { video_url: 'u', resolution: '4K', video_seconds: 8 }).credits, 48);
  assert.equal(est('upscale_video', { video_url: 'u' }).uncertain, true, 'unknown length → worst case, flagged');
  assert.equal(spendGuard('upscale_video', { video_url: 'u', resolution: '4K', max_credits: 100 }).isError, true, '60s × 6 cr exceeds the cap');
  assert.equal(est('generate_speech', { prompt: 'x' }).credits, 12);
  for (const tool of ['upscale_image', 'upscale_video', 'generate_speech']) assert.equal(typeof P[A[tool].pricingKey], 'number', `${tool} is priced`);
  assert.deepEqual(buildSpeechInput({ prompt: 'a fox story' }), { input: { customMode: false, prompt: 'a fox story' } });
  assert.deepEqual(buildSpeechInput({ script: 'Hello.', tone: 'warm', variety: 2, vocal_gender: 'f', background_music: false }),
    { input: { customMode: true, script: 'Hello.', tone: 'warm', variety: 2, vocalGender: 'f', backgroundMusic: false } });
  assert.match(buildSpeechInput({ prompt: 'x', script: 'y' }).error, /EITHER prompt/);
  assert.match(buildSpeechInput({ prompt: 'x', variety: 2 }).error, /only work in Advanced mode/);
  assert.match(buildSpeechInput({ script: 'y', variety: 9 }).error, /0 to 4/);
  assert.match(buildSpeechInput({}).error, /needs prompt/);

  // Kling re-pricing (#134, #140)
  assert.equal(est('generate_video', { model: 'kling/text-to-video' }).credits, 63, '5s silent = 63 cr');
  assert.equal(est('generate_video', { model: 'kling/image-to-video', model_options: { duration: '10', sound: true } }).credits, 252, '10s with audio = 252 cr');
  assert.equal(V['kling/v2-1-master-text-to-video'], undefined, 'Master retired upstream (#145)');
  assert.equal(P['kling/v2-1-master-image-to-video'], undefined);
  assert.equal(P['kling/v2-1-standard'] * 5, 50.5);
  assert.equal(P['kling/v2-1-pro'] * 5, 88);
  assert.equal(P['kling/motion-control'], 12.6);
});

test('v5.12.0 — LTX 2.5 (#143) and Kling Image 4.0 (#144)', async () => {
  const { MODEL_REGISTRY: I, VIDEO_MODEL_REGISTRY: V, estimateCallCredits: est } = await import('../server.mjs');
  // LTX 2.5 Fast: 1080p / 10 s default; 1440p or 48-50 fps cap at 10 s; Pro has no 1440p
  const fast = V['ltx/2-5-fast-text-to-video'];
  assert.deepEqual(fast.buildInput('p', '9:16', null, {}), { prompt: 'p', resolution: '1080p', fps: 24, duration: 10, aspect_ratio: '9:16' });
  assert.throws(() => fast.buildInput('p', '16:9', null, { resolution: '1440p', duration: 12 }), /max 10 s at 1440p/);
  assert.throws(() => fast.buildInput('p', '16:9', null, { fps: 50, duration: 14 }), /max 10 s at 50 fps/);
  assert.equal(fast.buildInput('p', '16:9', null, { resolution: '720p', duration: 20 }).duration, 20);
  assert.throws(() => V['ltx/2-5-pro-text-to-video'].buildInput('p', '16:9', null, { resolution: '1440p' }), /Fast only/);
  assert.deepEqual(V['ltx/2-5-pro-image-to-video'].buildInput('p', '16:9', ['img'], { duration: 6 }), { prompt: 'p', resolution: '1080p', fps: 24, duration: 6, image_url: 'img' });
  const a2v = V['ltx/2-5-fast-audio-to-video'];
  assert.throws(() => a2v.buildInput('p', '16:9', [], {}), /needs model_options.audio_url/);
  assert.deepEqual(a2v.buildInput('p', '16:9', ['img'], { audio_url: 'a', duration: 5.5 }), { prompt: 'p', resolution: '1080p', fps: 24, audio_url: 'a', image_url: 'img', duration: 5.5 });
  assert.equal(est('generate_video', { model: 'ltx/2-5-fast-text-to-video' }).credits, 156);
  assert.equal(est('generate_video', { model: 'ltx/2-5-fast-image-to-video', model_options: { resolution: '1440p', duration: 10 } }).credits, 228);
  assert.equal(est('generate_video', { model: 'ltx/2-5-pro-text-to-video', model_options: { resolution: '720p', duration: 6 } }).credits, 86.4);
  // audio-to-video bills the real output length: the audio, capped at 20 s (10 s at 1440p)
  assert.equal(est('generate_video', { model: 'ltx/2-5-fast-audio-to-video', model_options: { audio_url: 'a', audio_duration: 8 } }).credits, 124.8);
  assert.equal(est('generate_video', { model: 'ltx/2-5-fast-audio-to-video', model_options: { audio_url: 'a', audio_duration: 30, resolution: '1440p' } }).credits, 228);

  // Kling Image 4.0: T2I without refs, @image_N must exist, series needs count, refs + elements ≤ 10
  const k = I['kling-4-0/image'];
  assert.deepEqual(k.buildInput('an apple', '1:1', [], {}), { prompt: 'an apple', mode: 'default', resolution: '2k', aspect_ratio: '1:1', count: 1 });
  assert.throws(() => k.buildInput('@image_2', 'auto', ['u'], {}), /mentions @image_2 but only 1/);
  assert.throws(() => k.buildInput('x', 'auto', [], { mode: 'series' }), /needs model_options.count 2-10/);
  assert.throws(() => k.buildInput('x', 'auto', [], { elements: [{ name: 'object_1', image_urls: ['a', 'b'] }] }), /invalid element name/);
  assert.throws(() => k.buildInput('x', 'auto', Array(9).fill('u'), { elements: [{ name: 'A', image_urls: ['a', 'b'] }, { name: 'B', image_urls: ['a', 'b'] }] }), /must total ≤ 10/);
  assert.equal(est('generate_image', { model: 'kling-4-0/image' }).credits, 11.3);
  assert.equal(est('generate_image', { model: 'kling-4-0/image', image_urls: ['a', 'b'], model_options: { resolution: '8k', count: 3 } }).credits, 85.9);
  // Long Image: ecommerce vs webpage fields are mutually exclusive (kie 422s the mix)
  const L = I['kling-4-0/long-image'];
  assert.throws(() => L.buildInput('p', undefined, [], {}), /needs 1-3 product images/);
  assert.throws(() => L.buildInput('p', undefined, ['u'], { skill: 'webpage' }), /doesn't take image_urls/);
  assert.deepEqual(L.buildInput('p', undefined, [], { skill: 'webpage', subject_image: 's' }), { prompt: 'p', skill: 'webpage', resolution: '2k', subject_image: 's' });
  assert.equal(est('generate_image', { model: 'kling-4-0/long-image', image_urls: ['a'] }).credits, 99.5);
  assert.equal(est('generate_image', { model: 'kling-4-0/long-image', model_options: { skill: 'webpage', resolution: '1k' } }).credits, 99);
  // KIE NSFW Moderation: flat 0.15 cr per check, guarded like the other paid tools
  assert.equal(est('moderate_content', { text: 'a prompt' }).credits, 0.15);
});

test('v5.13.0 — Nano Banana 3 (#156) and LongCat Avatar 1.6 (#159)', async () => {
  const { MODEL_REGISTRY, VIDEO_MODEL_REGISTRY: V, PRICING, estimateCallCredits } = await import('../server.mjs');
  const { PRICING_ESTIMATED } = await import('../data/pricing.mjs');
  const nb3 = MODEL_REGISTRY['nano-banana-3'];
  assert.equal(nb3.apiModel, 'nano-banana-3');
  assert.deepEqual(nb3.buildInput('p', undefined, [], {}), { prompt: 'p', aspect_ratio: 'auto', resolution: '1K' }, 'kie defaults left to kie');
  assert.deepEqual(nb3.buildInput('p', '1:8', Array(16).fill('u'), { resolution: '8K', background: 'transparent', output_format: 'png' }),
    { prompt: 'p', aspect_ratio: '1:8', resolution: '8K', image_input: Array(14).fill('u'), background: 'transparent', output_format: 'png' });
  assert.equal(nb3.buildInput('p', 'auto', Array(16).fill('u'), { mask_url: 'm' }).image_input.length, 13, 'mask: ≤ 13 images');
  assert.throws(() => nb3.buildInput('p', 'auto', [], { mask_url: 'm' }), /image_urls/);
  assert.throws(() => nb3.buildInput('p', '16:9', ['i'], { mask_url: 'm' }), /aspect_ratio/);
  assert.throws(() => nb3.buildInput('p', 'auto', ['i'], { mask_url: 'm', background: 'opaque' }), /background/);
  assert.throws(() => nb3.buildInput('p', 'auto', ['i'], { mask_url: 'm', video_url: 'v' }), /video_url/);
  assert.equal(PRICING['nano-banana-3'], 4);
  assert.ok(PRICING_ESTIMATED.has('nano-banana-3'), 'published price, not live-verified');
  const img = (resolution) => estimateCallCredits('generate_image', { model: 'nano-banana-3', model_options: { resolution } }).credits;
  assert.deepEqual(['1K', '2K', '4K', '8K'].map(img), [4, 6, 9, 18]);

  const lc = V['longcat/avatar-1-6'];
  assert.deepEqual(lc.buildInput('talk', undefined, ['img', 'x'], { audio_url: 'a.wav', resolution: '480p', seed: 7 }),
    { image_url: 'img', audio_url: 'a.wav', resolution: '480p', prompt: 'talk', seed: 7 });
  assert.equal(lc.buildInput('', undefined, ['img'], { audio_url: 'a' }).resolution, '720p');
  assert.throws(() => lc.buildInput('p', undefined, ['img'], {}), /audio_url/);
  assert.throws(() => lc.buildInput('p', undefined, [], { audio_url: 'a' }), /image/);
  const est = (model_options) => estimateCallCredits('generate_video', { model: 'longcat/avatar-1-6', model_options });
  assert.equal(est({ resolution: '480p', audio_duration: 4.5 }).credits, 27, 'live 2026-12-14: 27 cr for 4.5 s at 480p');
  assert.equal(est({ audio_duration: 10 }).credits, 120, '720p default: 12 cr/s');
  assert.equal(est({}).uncertain, true, 'unknown audio length → flagged');
  assert.ok(!PRICING_ESTIMATED.has('longcat/avatar-1-6'), 'measured live');
});

test('v5.14.0 — upscale_image model=nano-banana-3 (#157)', async () => {
  const { estimateCallCredits: est } = await import('../server.mjs');
  const { PRICING, PRICING_ESTIMATED } = await import('../data/pricing.mjs');
  assert.equal(PRICING['nano-banana-3-upscale'], 6);
  assert.deepEqual(['2K', '4K', '8K'].map((resolution) => est('upscale_image', { image_url: 'u', model: 'nano-banana-3', resolution }).credits), [6, 9, 18]);
  const d = est('upscale_image', { image_url: 'u', model: 'nano-banana-3' });
  assert.equal(d.credits, 6, '2K default');
  assert.equal(d.uncertain, true, 'published price, not live-verified');
  assert.ok(PRICING_ESTIMATED.has('nano-banana-3-upscale'));
  assert.equal(est('upscale_image', { image_url: 'u', upscale_factor: '4' }).credits, 4, 'default model unchanged');
});

test('v5.15.0 — PixVerse V7 (#161), HappyWan (#158), NB3 layers + segment (#157)', async () => {
  const { VIDEO_MODEL_REGISTRY: V, estimateCallCredits } = await import('../server.mjs');
  const { PRICING, PRICING_ESTIMATED } = await import('../data/pricing.mjs');
  const { AUDIO_TOOLS_REGISTRY: A } = await import('../data/registry-audio.mjs');
  const est = (model, model_options) => estimateCallCredits('generate_video', { model, model_options });

  // PixVerse V7
  assert.deepEqual(V['pixverse-v7/text-to-video'].buildInput('p', '21:9', [], {}), { prompt: 'p', aspect_ratio: '21:9', quality: '720p', duration: 5 });
  assert.deepEqual(V['pixverse-v7/image-to-video'].buildInput('', undefined, ['a', 'b'], { quality: '2k', duration: 60, generate_audio_switch: false }),
    { image_urls: ['a'], quality: '2k', duration: 60, generate_audio_switch: false });
  assert.equal(est('pixverse-v7/text-to-video', {}).credits, 71, '720p × 5 s default');
  assert.equal(est('pixverse-v7/image-to-video', { quality: '2k', duration: 10 }).credits, 534);
  assert.equal(est('pixverse-v7/text-to-video', { quality: '480p', duration: 3, generate_audio_switch: true }).credits, 21.6, 'audio is free');
  assert.equal(V['pixverse-v7/reference-to-video'], undefined, 'R2V not added (reference-video billing unproven)');

  // HappyWan
  const hw = V['happywan/video'];
  assert.deepEqual(hw.buildInput('p', undefined, [], {}), { resolution: '480P', aspect_ratio: 'adaptive', duration: 5, prompt: 'p' }, 'default 5 s (Eli 2026-12-15)');
  assert.equal(hw.buildInput('p', '16:9', [], { duration: -1 }).duration, -1, '-1 allowed');
  const fl = hw.buildInput('', '16:9', ['f', 'l'], {});
  assert.deepEqual([fl.first_frame_url, fl.last_frame_url, fl.reference_image_urls], ['f', 'l', undefined], '1-2 images → frames');
  assert.deepEqual(hw.buildInput('p', '16:9', ['a', 'b', 'c'], {}).reference_image_urls, ['a', 'b', 'c'], '3+ images → references');
  assert.deepEqual(hw.buildInput('p', '16:9', ['a'], { image_role: 'reference' }).reference_image_urls, ['a']);
  const ed = hw.buildInput('make it night', '16:9', [], { reference_task_type: 'edit', reference_video_urls: ['v'] });
  assert.deepEqual([ed.duration, ed.aspect_ratio, ed.reference_task_type], [-1, 'adaptive', 'edit'], 'edit forces -1 + adaptive');
  assert.throws(() => hw.buildInput('p', '16:9', [], { reference_task_type: 'extend' }), /reference_video_urls/);
  assert.throws(() => hw.buildInput('p', '16:9', [], { reference_task_type: 'edit', reference_video_urls: ['v'], duration: 5 }), /-1/);
  assert.throws(() => hw.buildInput('p', '16:9', ['a'], { first_frame_url: 'f', image_role: 'reference' }), /cannot be combined/);
  assert.throws(() => hw.buildInput('', '16:9', [], {}), /prompt or at least one/);
  assert.throws(() => hw.buildInput('p', '16:9', [], { duration: 1 }), /2 to 45/);
  assert.equal(est('happywan/video', {}).credits, 50, '480P × 5 s');
  assert.equal(est('happywan/video', { resolution: '1080P', duration: 10 }).credits, 400);
  assert.equal(est('happywan/video', { duration: -1 }).credits, 150, '-1 priced at 15 s');
  assert.equal(est('happywan/video', { duration: -1 }).uncertain, true);
  assert.equal(est('happywan/video', { resolution: '720P', duration: 5, reference_video_urls: ['v'], input_video_seconds: 10 }).credits, 300, 'input billed at the output rate');
  assert.equal(est('happywan/video-prime', { resolution: '720P', duration: 5, reference_video_urls: ['v'], input_video_seconds: 10 }).credits, 308, '28 × 5 + 16.8 × 10');
  assert.equal(est('happywan/video-prime', {}).credits, 68);

  // Nano Banana 3 layers + segment
  const tool = (name, args) => estimateCallCredits(name, args);
  assert.equal(tool('seedream_layer_decompose', { tier: 'nb3', image_url: 'u' }).credits, 16, 'auto ≈ 4 layers × 4 cr @1K');
  assert.equal(tool('seedream_layer_decompose', { tier: 'nb3', image_url: 'u', size: '2K', num_layers: 5 }).credits, 30, 'kie example: 5 × 6');
  assert.equal(tool('seedream_layer_decompose', { tier: 'nb3', image_url: 'u', size: '8K', layer_prompts: ['bg', 'a', 'b'] }).credits, 54);
  assert.equal(tool('seedream_layer_decompose', { tier: 'flash', prompt: 'x' }).credits, 9.72, 'older tiers unchanged');
  assert.equal(tool('nano_banana_segment', { image_url: 'u', objects: ['a', 'b'] }).credits, 8, 'kie example: 2 objects @1K');
  assert.equal(tool('nano_banana_segment', { image_url: 'u', marked_image_url: 'm', resolution: '4K' }).credits, 9);
  assert.equal(A['nano_banana_segment'].pricingKey, 'nano-banana-3-segment');
  for (const k of ['pixverse-v7/text-to-video', 'pixverse-v7/image-to-video', 'happywan/video', 'happywan/video-prime', 'nano-banana-3-segment', 'nano-banana-3-layer-decomposition']) {
    assert.equal(typeof PRICING[k], 'number', `${k} priced`);
    assert.ok(PRICING_ESTIMATED.has(k), `${k} is a published-price estimate`);
  }
});

test('v5.16.0 — Ideogram 4.6 Dev (#164), Kling 4.5 Preview (#165), Seedance 2.6 (#166), Muse Video 2.0 (#167)', async () => {
  const { MODEL_REGISTRY: I, VIDEO_MODEL_REGISTRY: V, estimateCallCredits } = await import('../server.mjs');
  const { PRICING, PRICING_ESTIMATED } = await import('../data/pricing.mjs');
  const est = (model, model_options) => estimateCallCredits('generate_video', { model, model_options });
  const img = (args) => estimateCallCredits('generate_image', args);

  // Ideogram 4.6 Dev
  const it = I['ideogram/v4-6-dev-text-to-image'];
  const ie = I['ideogram/v4-6-dev-edit'];
  assert.deepEqual(it.buildInput('p', undefined, null, {}), { prompt: 'p', image_size: 'auto' });
  assert.deepEqual(it.buildInput('p', '2:3', null, {}).image_size, { width: 1664, height: 2496 }, 'tool default 2:3 → exact size within 2K');
  assert.deepEqual(ie.buildInput('p', '2:3', ['src'], {}).image_size, 'auto', 'edit ignores plain ratios');
  assert.deepEqual(it.buildInput('p', 'landscape_16_9', null, { enable_prompt_expansion: false, seed: 7 }), { prompt: 'p', image_size: 'landscape_16_9', enable_prompt_expansion: false, seed: 7 });
  assert.deepEqual(it.buildInput('p', 'auto', null, { width: 3072, height: 2048 }).image_size, { width: 3072, height: 2048 });
  assert.throws(() => it.buildInput('p', 'auto', null, { width: 3000, height: 2048 }), /multiple of 32/);
  assert.throws(() => it.buildInput('p', 'auto', null, { width: 2048 }), /together/);
  assert.throws(() => it.buildInput('p', 'auto', null, { width: 4096, height: 512 }), /6 ×/);
  assert.deepEqual(ie.buildInput('p', undefined, ['src', 'r1', 'r2'], {}), { prompt: 'p', image_url: 'src', image_size: 'auto', reference_image_urls: ['r1', 'r2'] });
  assert.throws(() => ie.buildInput('p', 'auto', ['s', 'a', 'b', 'c', 'd', 'e'], {}), /at most 4/);
  assert.equal(img({ model: 'ideogram/v4-6-dev-text-to-image' }).credits, 5, '2:3 default → 1664×2496 → 2K tier');
  assert.equal(img({ model: 'ideogram/v4-6-dev-text-to-image', model_options: { width: 3072, height: 2048 } }).credits, 10, '> 2048² px → 4K tier');
  assert.equal(img({ model: 'ideogram/v4-6-dev-text-to-image', model_options: { width: 4096, height: 1024 } }).credits, 5, 'exactly 2048² px is still 2K');
  assert.equal(img({ model: 'ideogram/v4-6-dev-edit', image_urls: ['s'] }).uncertain, true, 'edit auto follows the source size');
  assert.equal(img({ model: 'ideogram/v4-6-dev-edit', image_urls: ['s'], aspect_ratio: 'square_hd' }).credits, 5);

  // Kling 4.5 Preview
  assert.deepEqual(V['kling-4-5-preview/text-to-video'].buildInput('p', undefined, [], {}), { prompt: 'p', aspect_ratio: 'auto', resolution: '480p', duration: 5 });
  assert.deepEqual(V['kling-4-5-preview/image-to-video'].buildInput('', undefined, ['f', 'l'], { resolution: '1080p', duration: 45 }),
    { first_frame_url: 'f', resolution: '1080p', duration: 45, last_frame_url: 'l' });
  assert.equal(est('kling-4-5-preview/text-to-video', {}).credits, 59, '480p × 5 s (11.8 cr/s since #170)');
  assert.equal(est('kling-4-5-preview/image-to-video', { resolution: '1080p', duration: 10 }).credits, 442);

  // Seedance 2.6
  const sd = V['bytedance/seedance-2-6'];
  assert.deepEqual(sd.buildInput('p', '16:9', [], {}), { prompt: 'p', aspect_ratio: '16:9', duration: 5, resolution: '720p' });
  assert.equal(sd.buildInput('p', '16:9', ['f'], {}).aspect_ratio, 'adaptive', 'first frame forces adaptive');
  const ed = sd.buildInput('p', '16:9', [], { reference_video_urls: ['v'], omni_reference_task_type: 'edit' });
  assert.deepEqual([ed.duration, ed.aspect_ratio], [-1, 'adaptive']);
  assert.throws(() => sd.buildInput('p', '16:9', [], { omni_reference_task_type: 'extend', reference_image_urls: ['i'] }), /needs reference_video_urls/);
  assert.throws(() => sd.buildInput('p', '16:9', [], { reference_image_urls: Array(31).fill('i') }), /30 reference images/);
  assert.throws(() => sd.buildInput('p', '16:9', [], { duration: 3 }), /4-30/);
  assert.equal(est('bytedance/seedance-2-6', {}).credits, 332.5, '720p × 5 s');
  assert.equal(est('bytedance/seedance-2-6', { resolution: '4k', duration: 4 }).credits, 1068);
  assert.equal(est('bytedance/seedance-2-6', { resolution: '1080p', duration: 5, reference_video_urls: ['v'] }).credits, 1005, '100.5 × (5 out + ~5 in)');

  // Muse Video 2.0
  const mu = V['muse/video-2-0'];
  assert.deepEqual(mu.buildInput('p', undefined, [], {}), { prompt: 'p', ratio: '16:9', resolution: '720p', duration: 10 });
  assert.deepEqual(mu.buildInput('p', 'auto', ['a'], { previous_video: 'v0', duration: -1 }), { prompt: 'p', ratio: 'auto', resolution: '720p', duration: -1, reference_images: ['a'], previous_video: 'v0' });
  assert.throws(() => mu.buildInput('p', '16:9', [], { duration: 3 }), /4-30/);
  assert.throws(() => mu.buildInput('p', '16:9', [], { reference_videos: Array(6).fill('v') }), /5 reference videos/);
  assert.equal(est('muse/video-2-0', {}).credits, 60, '6 cr/s × 10 s');
  assert.equal(est('muse/video-2-0', { duration: -1 }).credits, 180, '-1 → longest (30 s), never negative');
  assert.equal(est('bytedance/seedance-2-6', { duration: -1 }).credits, 1995, '66.5 × 30 s');
  assert.equal(est('bytedance/seedance-2-5-flash', { duration: -1, reference_video_urls: ['v'], omni_reference_task_type: 'edit' }).credits, 1530, '25.5 × (30 + 30)');
  assert.equal(est('bytedance/seedance-2-5-flash', { duration: -1 }).uncertain, true);

  for (const k of ['kling-4-5-preview/text-to-video', 'kling-4-5-preview/image-to-video', 'bytedance/seedance-2-6', 'muse/video-2-0']) {
    assert.equal(typeof PRICING[k], 'number', `${k} priced`);
    assert.ok(PRICING_ESTIMATED.has(k), `${k} is a published-price estimate`);
  }
});

test('v5.17.0 — Kling 4.5 Preview re-price (#170) + R2V (#171), Muse Image 2.0 (#173)', async () => {
  const { MODEL_REGISTRY: I, VIDEO_MODEL_REGISTRY: V, estimateCallCredits } = await import('../server.mjs');
  const { PRICING, PRICE_TIERS, PRICING_ESTIMATED } = await import('../data/pricing.mjs');
  const est = (model, model_options, extra = {}) => estimateCallCredits('generate_video', { model, model_options, ...extra });

  // Kling 4.5 Preview: promo ended — 11.8 / 44.2 cr/s for all three
  for (const k of ['text-to-video', 'image-to-video', 'reference-to-video']) {
    const id = `kling-4-5-preview/${k}`;
    assert.equal(PRICING[id], 11.8, id);
    assert.deepEqual(PRICE_TIERS[id].prices, { '480p': 11.8, '1080p': 44.2 }, id);
    assert.ok(PRICING_ESTIMATED.has(id), `${id} is a published-price estimate`);
  }
  const r2v = V['kling-4-5-preview/reference-to-video'];
  assert.equal(r2v.apiModel, 'kling-4.5-preview/reference-to-video');
  assert.equal(r2v.requiresImage, true);
  assert.deepEqual(r2v.buildInput('@image_1 walks', undefined, ['a'], {}), { prompt: '@image_1 walks', image_urls: ['a'], aspect_ratio: '16:9', resolution: '480p', duration: 5 });
  assert.deepEqual(r2v.buildInput('p', '9:16', ['a', 'b'], { resolution: '1080p', duration: 45 }), { prompt: 'p', image_urls: ['a', 'b'], aspect_ratio: '9:16', resolution: '1080p', duration: 45 });
  assert.throws(() => r2v.buildInput('p', '16:9', Array(10).fill('x'), {}), /at most 9/);
  assert.ok(!r2v.aspectRatios.includes('auto'), 'R2V has no auto ratio');
  assert.equal(est('kling-4-5-preview/reference-to-video', {}, { image_urls: ['a'] }).credits, 59, '480p × 5 s');
  assert.equal(est('kling-4-5-preview/reference-to-video', { resolution: '1080p', duration: 10 }, { image_urls: ['a'] }).credits, 442);

  // Muse Image 2.0
  const mu = I['muse/image-2-0'];
  assert.equal(mu.apiModel, 'muse/image-2-0');
  assert.deepEqual(mu.buildInput('p', undefined, [], {}), { prompt: 'p', aspect_ratio: 'auto' });
  assert.deepEqual(mu.buildInput('p', '16:9', ['a', 'b'], { resolution: '2K', output_format: 'png' }), { prompt: 'p', images: ['a', 'b'], aspect_ratio: '16:9', resolution: '2K', output_format: 'png' });
  assert.equal(mu.buildInput('p', '2:3', ['src'], {}).aspect_ratio, 'auto', 'edit: the tool 2:3 default keeps the source shape');
  assert.equal(mu.buildInput('p', '2:3', [], {}).aspect_ratio, '2:3', 'T2I keeps 2:3');
  assert.deepEqual(mu.buildInput('p', '2:3', null, { image_size: '1280x720', resolution: '2K' }), { prompt: 'p', image_size: '1280x720' }, 'image_size overrides ratio + resolution');
  assert.throws(() => mu.buildInput('p', 'auto', Array(11).fill('x'), {}), /at most 10/);
  assert.throws(() => mu.buildInput('p', 'auto', [], { image_size: '1280*720' }), /WxH/);
  assert.throws(() => mu.buildInput('p', 'auto', [], { image_size: '256x256' }), /262,144/);
  assert.throws(() => mu.buildInput('p', 'auto', [], { image_size: '4000x800' }), /1:4 and 4:1/);
  const e = estimateCallCredits('generate_image', { model: 'muse/image-2-0', model_options: { resolution: '2K' } });
  assert.equal(e.credits, 1, 'flat 1 cr at 1K or 2K');
  assert.equal(e.uncertain, true, 'published price, not live-verified');
});

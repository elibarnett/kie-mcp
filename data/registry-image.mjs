// Extracted from server.mjs for reviewability (issue #46). Pure data — no
// server-scope references. Imported (and re-exported) by server.mjs.


// MiniMax H3 Image: either a tier (resolution + aspect_ratio) or an exact width × height —
// kie rejects the two together, and a lone width or height.
function minimaxH3ImageInput(id, prompt, aspectRatio, imageUrls, opts) {
  const input = { prompt };
  if (imageUrls) input.image_urls = imageUrls;
  const w = opts.width, h = opts.height;
  if ((w === undefined) !== (h === undefined)) throw new Error(`${id}: width and height must be set together`);
  if (w !== undefined) {
    if (opts.resolution) throw new Error(`${id}: pass either width + height or resolution, not both`);
    const px = w * h, ratio = w / h;
    if (px < 655360 || px > 20000000) throw new Error(`${id}: width × height must be 655,360-20,000,000 px (got ${px})`);
    if (ratio < 1 / 3 || ratio > 3) throw new Error(`${id}: width : height must be between 1:3 and 3:1`);
    input.width = w; input.height = h;   // aspect_ratio is deliberately not sent
  } else {
    input.aspect_ratio = aspectRatio || 'auto';
    input.resolution = opts.resolution || '2K';
  }
  for (const k of ['expand_prompt', 'seed', 'output_format']) if (opts[k] !== undefined) input[k] = opts[k];
  return input;
}

// Ideogram 4.6 Dev (Dec 2026, #164): image_size is a preset name (passed as aspect_ratio) or a
// custom { width, height } (each 256-4096 px, a multiple of 32, long side ≤ 6 × short side).
// Billed per image by OUTPUT size: ≤ 2048×2048 px total = 5 cr, larger (custom sizes only) = 10 cr.
// Plain ratios (generate_image's default is 2:3) map to exact sizes that stay within the 2K tier (≤ 2048² px).
const IDEOGRAM46_PRESETS = ['auto', 'square_hd', 'square', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'];
const IDEOGRAM46_RATIO_SIZES = {
  '1:1': [2048, 2048], '2:3': [1664, 2496], '3:2': [2496, 1664], '3:4': [1728, 2304],
  '4:3': [2304, 1728], '9:16': [1440, 2560], '16:9': [2560, 1440], '21:9': [2912, 1248],
};
function ideogram46Input(id, prompt, aspectRatio, imageUrl, opts) {
  const input = { prompt };
  if (imageUrl) input.image_url = imageUrl;
  const w = opts.width, h = opts.height;
  if ((w === undefined) !== (h === undefined)) throw new Error(`${id}: width and height must be set together`);
  if (w !== undefined) {
    for (const [k, v] of [['width', w], ['height', h]]) {
      if (!Number.isInteger(v) || v < 256 || v > 4096 || v % 32) throw new Error(`${id}: ${k} must be a whole number 256-4096 and a multiple of 32 (got ${v})`);
    }
    if (Math.max(w, h) > 6 * Math.min(w, h)) throw new Error(`${id}: the long side may be at most 6 × the short side`);
    input.image_size = { width: w, height: h };
  } else if (IDEOGRAM46_RATIO_SIZES[aspectRatio] && !imageUrl) {
    const [rw, rh] = IDEOGRAM46_RATIO_SIZES[aspectRatio];
    input.image_size = { width: rw, height: rh };
  } else {
    // Edit: only preset names count — a plain ratio would replace "auto", which keeps the source size and untouched areas.
    input.image_size = IDEOGRAM46_PRESETS.includes(aspectRatio) ? aspectRatio : 'auto';
  }
  if (opts.reference_image_urls?.length) {
    if (opts.reference_image_urls.length > 4) throw new Error(`${id}: at most 4 reference_image_urls`);
    input.reference_image_urls = opts.reference_image_urls;
  }
  for (const k of ['enable_prompt_expansion', 'seed']) if (opts[k] !== undefined) input[k] = opts[k];
  return input;
}

// Kling 4.0 Image (Nov 2026, #144): validate what kie would 422 on, before submitting.
// Reference images are @image_1… in array order; elements are @Name (2-4 views each);
// image_urls + elements ≤ 10; series mode needs count 2-10, default mode 1-9.
function kling4ImageInput(prompt, aspectRatio, imageUrls, opts) {
  const id = 'kling-4-0/image';
  const imgs = imageUrls || [];
  const elements = opts.elements || [];
  if (imgs.length + elements.length > 10) throw new Error(`${id}: image_urls + elements must total ≤ 10 (got ${imgs.length} + ${elements.length})`);
  const NAME = /^[一-龥A-Za-z0-9_]{1,20}$/;
  const RESERVED = /^(image|object)_\d+$/i;
  const seen = new Set();
  for (const el of elements) {
    if (!NAME.test(el?.name || '') || RESERVED.test(el.name)) throw new Error(`${id}: invalid element name "${el?.name}" — 1-20 letters/digits/underscore/Chinese, not image_N / object_N`);
    if (seen.has(el.name.toLowerCase())) throw new Error(`${id}: duplicate element name "${el.name}"`);
    seen.add(el.name.toLowerCase());
    if (!Array.isArray(el.image_urls) || el.image_urls.length < 2 || el.image_urls.length > 4) throw new Error(`${id}: element "${el.name}" needs 2-4 image_urls (views of the same subject, primary view first)`);
  }
  for (const m of String(prompt).matchAll(/@image_(\d+)(?![A-Za-z0-9_])/g)) {
    if (Number(m[1]) < 1 || Number(m[1]) > imgs.length) throw new Error(`${id}: prompt mentions @image_${m[1]} but only ${imgs.length} image_urls ${imgs.length === 1 ? 'was' : 'were'} given`);
  }
  const mode = opts.mode || 'default';
  const count = opts.count ?? (mode === 'series' ? undefined : 1);
  if (mode === 'series' && (count === undefined || count < 2 || count > 10)) throw new Error(`${id}: mode "series" needs model_options.count 2-10`);
  if (mode === 'default' && (count < 1 || count > 9)) throw new Error(`${id}: count must be 1-9 in default mode (series allows 2-10)`);
  const input = { prompt, mode, resolution: opts.resolution || '2k', aspect_ratio: aspectRatio || 'auto', count };
  if (imgs.length) input.image_urls = imgs;
  if (elements.length) input.elements = elements;
  return input;
}

// Kling 4.0 Long Image: one long image per task. skill "ecommerce" needs 1-3 product images
// (image_urls) and takes `length`; skill "webpage" takes style_image / subject_image only.
// kie 422s any field from the other skill, so reject the mix here with a clear message.
function kling4LongImageInput(prompt, imageUrls, opts) {
  const id = 'kling-4-0/long-image';
  const skill = String(opts.skill || 'ecommerce').toLowerCase();
  const imgs = imageUrls || [];
  const input = { prompt, skill, resolution: opts.resolution || '2k' };
  if (skill === 'ecommerce') {
    if (imgs.length < 1 || imgs.length > 3) throw new Error(`${id}: skill "ecommerce" needs 1-3 product images in image_urls (referenced as @image_1…)`);
    if (opts.style_image || opts.subject_image) throw new Error(`${id}: style_image / subject_image are for skill "webpage" only`);
    input.image_urls = imgs;
    input.length = opts.length || 'medium';
  } else {
    if (imgs.length) throw new Error(`${id}: skill "webpage" doesn't take image_urls — pass model_options.style_image (@style) and/or subject_image (@subject)`);
    if (opts.length) throw new Error(`${id}: length is for skill "ecommerce" only`);
    if (opts.style_image) input.style_image = opts.style_image;
    if (opts.subject_image) input.subject_image = opts.subject_image;
  }
  return input;
}

export const MODEL_REGISTRY = {
  // ── GPT-4o (dedicated endpoint) ──
  'gpt4o': {
    name: 'GPT-4o Image',
    description: 'Best all-rounder — LLM-first image gen with strongest instruction-following and text rendering. Warm color bias. Only 3 aspect ratios.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'editing', 'architecture', 'concept-art', 'game-art'],
    research: { verdict: 'Best all-rounder for instruction-following and text rendering. LLM-first architecture means it understands complex prompts. Not best for raw aesthetics (Midjourney wins) or speed (Flux wins). Warm color bias toward yellow/orange. Only 3 aspect ratios (1:1, 3:2, 2:3). Conversational editing is killer feature. 6 credits is solid mid-tier value for text-heavy professional output.', bestFor: ['text-in-image rendering (posters, infographics, UI mockups)', 'complex multi-element compositions', 'iterative conversational refinement', 'marketing materials and pitch decks', 'style transfer and retexturing', 'transparent PNG output', 'blueprint and floor plan interpretation'], weaknesses: ['warm yellow/orange color bias — specify neutral white balance', 'only 3 aspect ratios: 1:1, 3:2, 2:3', 'slow: 20-120s vs Flux 4.5s', 'hands and anatomy still problematic', 'over-sharpening artifacts', 'context bleed across chat sessions', 'non-Latin text unreliable'], promptTechniques: ['always specify aspect ratio explicitly', 'describe light sources to prevent darkening bias', 'put exact text in quotes with font style and placement', 'break complex scenes into steps via follow-up messages', 'specify color palette to counter warm bias', 'use camera/lens type for photorealism: "Canon EOS R5, 85mm f/1.4"'], communityInsights: ['290% usage increase Jan-Mar 2025; 150M+ images in first weeks (OpenAI)', '62% of generated images used professionally (OpenAI data)', 'text accuracy benchmark: near-flawless for simple text, degrades on complex compositions', 'Freepik engineering documented warm color bias with RGB scaling fix'], costEfficiency: '6 credits — mid-tier. Cost-effective for text-heavy professional output where fewer iterations needed. Midjourney cheaper per aesthetic image.', comparedTo: { 'nano-banana-2': 'NB2 is faster with more aspect ratios (8 cr since Oct 2026; nano-banana-2-1 is 4 cr). GPT-4o wins on instruction-following and text.', 'ideogram/v3-text-to-image': 'Ideogram better for design-oriented text layouts. GPT-4o better for complex multi-element compositions.', 'flux-kontext-pro': 'Flux better for editing precision. GPT-4o better for creative ideation and text rendering.' }, lastResearched: '2026-04-19', sources: ['https://openai.com/index/introducing-4o-image-generation/', 'https://arxiv.org/abs/2504.02782', 'https://www.freepik.com/blog/fixing-openais-color-bias-with-simple-rgb-scaling/'] },
    endpoint: '/api/v1/gpt4o-image/generate',
    type: 'dedicated',
    aspectRatios: ['1:1', '3:2', '2:3'],
    options: {
      isEnhance: { type: 'boolean', default: false, description: 'Enable prompt enhancement' },
      enableFallback: { type: 'boolean', default: false, description: 'Fallback to backup model if unavailable' },
      fallbackModel: { type: 'string', enum: ['GPT_IMAGE_1', 'FLUX_MAX'], default: 'FLUX_MAX' },
    },
    buildBody(prompt, aspectRatio, imageUrls, opts) {
      const body = { prompt, size: aspectRatio, ...opts };
      if (imageUrls?.length) body.filesUrl = imageUrls;
      return body;
    },
  },

  // ── Flux Kontext (dedicated endpoint) ──
  'flux-kontext-pro': {
    name: 'Flux Kontext Pro',
    description: 'Production workhorse for AI image editing. Fastest context-aware editing. Winner over GPT-4o, DreamO for most use cases. 50 cr.',
    capabilities: ['photorealistic', 'editing', 'style-transfer', 'character-design', 'product-photography'],
    research: { verdict: 'Production workhorse for AI image editing. Fastest context-aware editing at half the cost of Max. Professional teams tested Pro vs Max vs GPT-4o vs DreamO — Pro won for most use cases on control, quality, and flexibility. Excels at iterative multi-turn editing with strong character preservation. The go-to for 90% of editing workflows.', bestFor: ['iterative multi-turn image editing', 'character consistency without fine-tuning', 'e-commerce product photography — white bg to lifestyle', 'text replacement on signs/labels/packaging', 'style transfer preserving identity', 'batch processing and high-volume production'], weaknesses: ['visual artifacts accumulate after 5+ editing turns', 'occasionally misunderstands spatial instructions', 'multiple input characters cause feature mixing', 'limited world knowledge', 'complex hand gestures still problematic', '512 token prompt limit'], promptTechniques: ['use preservation clauses: "Change X while maintaining same Y"', 'for text: ALWAYS use quotes: "Replace original with new text"', 'refer to subjects by description not pronouns', 'break complex edits into sequential single-change steps', 'add spatial anchoring for precise edits'], communityInsights: ['professional team: Pro won over Max, GPT-4o, DreamO for most use cases', 'home decor business cut photography from K/line to near-zero', 'marketing agency reduced image creation from 3 days to 3 hours', 'Artificial Analysis ranked Kontext rivaling Imagen 4 — not just editor, top-tier generator'], costEfficiency: '50 credits — same whether generating or editing. At half Max cost, delivers 90%+ quality for production work. Iterative workflow means 50 cr/step — plan edits in 2-3 steps.', comparedTo: { 'flux-kontext-max': 'Pro wins speed, cost (half), character consistency in multi-turn. Max wins typography and single-shot complex edits. Pro for 90% of work.', 'gpt4o': 'Pro is 8x faster, superior character consistency, better surgical edits. GPT-4o easier for beginners and creative ideation.' }, lastResearched: '2026-04-19', sources: ['https://bfl.ai/announcements/flux-1-kontext', 'https://fireworks.ai/blog/flux-kontext-launch', 'https://getimg.ai/blog/a-deep-dive-into-flux-1-kontext-most-powerful-image-editing-ai-yet'] },
    endpoint: '/api/v1/flux/kontext/generate',
    type: 'dedicated',
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    options: {
      outputFormat: { type: 'string', enum: ['jpeg', 'png'], default: 'png' },
      promptUpsampling: { type: 'boolean', default: false, description: 'Upsample prompt for more detail' },
      safetyTolerance: { type: 'number', min: 0, max: 6, default: 2 },
      enableTranslation: { type: 'boolean', default: true, description: 'Auto-translate non-English prompts' },
    },
    buildBody(prompt, aspectRatio, imageUrls, opts) {
      const body = { prompt, model: 'flux-kontext-pro', aspectRatio, outputFormat: 'png', ...opts };
      if (imageUrls?.length) body.inputImage = imageUrls[0];
      return body;
    },
  },
  'flux-kontext-max': {
    name: 'Flux Kontext Max',
    description: 'Premium tier — 2x Pro cost. Better typography, complex single-shot edits, style transfer fidelity. Rivals Imagen 4 in benchmarks.',
    capabilities: ['photorealistic', 'editing', 'style-transfer', 'character-design', 'typography'],
    research: { verdict: 'Premium tier for when perfection matters. Measurably better typography, superior style transfer, stronger prompt adherence on complex multi-element instructions. But 2x Pro price (100 cr) and only marginally better for most editing tasks. Reserve for hero images, premium brand campaigns, portfolio pieces, and precise typography. Also doubles as top-tier T2I — rivals Imagen 4 in benchmarks.', bestFor: ['premium typography — signs, packaging, branded materials', 'hero images for advertising campaigns', 'complex multi-element single-shot edits', 'maximum style transfer fidelity', 'print-ready assets for close-up inspection'], weaknesses: ['2x cost of Pro (100 cr)', 'slightly slower: 10-12s vs Pro 8-10s', 'occasionally introduces subtle character variations in multi-turn editing — Pro actually more consistent here', 'overkill for social media and batch processing'], promptTechniques: ['handles complex multi-element prompts better than Pro — be more ambitious', 'for typography: specify font characteristics explicitly', 'use as final polish pass after iterating with Pro'], communityInsights: ['Artificial Analysis: Max rivals Imagen 4 as T2I model, not just editor', 'professional teams: Pro still wins most use cases — Max for typography-critical work only', 'cost-conscious teams use Pro for 95%, Max only for final deliverables', 'typography results rival professional design software'], costEfficiency: '100 credits — 2x Pro. Justified for hero images replacing  photo shoots, typography-heavy work, premium client deliverables. NOT for batch processing or iteration.', comparedTo: { 'flux-kontext-pro': 'Max wins typography, complex single-shot, style transfer. Pro wins cost (half), speed, multi-turn consistency. Iterate with Pro, finish with Max.' }, lastResearched: '2026-04-19', sources: ['https://bfl.ai/announcements/flux-1-kontext', 'https://replicate.com/black-forest-labs/flux-kontext-max'] },
    endpoint: '/api/v1/flux/kontext/generate',
    type: 'dedicated',
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    options: {
      outputFormat: { type: 'string', enum: ['jpeg', 'png'], default: 'png' },
      promptUpsampling: { type: 'boolean', default: false },
      safetyTolerance: { type: 'number', min: 0, max: 6, default: 2 },
      enableTranslation: { type: 'boolean', default: true },
    },
    buildBody(prompt, aspectRatio, imageUrls, opts) {
      const body = { prompt, model: 'flux-kontext-max', aspectRatio, outputFormat: 'png', ...opts };
      if (imageUrls?.length) body.inputImage = imageUrls[0];
      return body;
    },
  },

  // ── Market models (generic createTask endpoint) ──
  // GPT Image 2 (latest — the smartest image model, OpenAI's newest)
  'gpt-image/2-text-to-image': {
    name: 'GPT Image 2',
    description: 'OpenAI\'s latest and smartest image model. 11 aspect ratios. 3s generation. Top-tier reasoning.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'editing', 'architecture', 'concept-art', 'game-art', 'latest'],
    type: 'market',
    apiModel: 'gpt-image-2-text-to-image',
    aspectRatios: ['auto', '1:1', '5:4', '9:16', '21:9', '16:9', '4:3', '3:2', '4:5', '3:4', '2:3'],
    options: {
      nsfw_checker: { type: 'boolean', default: false, description: 'Content filter on/off' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'gpt-image/2-image-to-image': {
    name: 'GPT Image 2 (img2img)',
    description: 'OpenAI flagship editor — #1 on Arena (ELO 1513 single-edit). Reasons ACROSS 16 refs for compositing. Wins multi-ref work; Flux still wins surgical edits.',
    capabilities: ['editing', 'style-transfer', 'text-rendering', 'reasoning', 'latest', 'multi-reference', 'composition'],
    research: { verdict: 'Thinking architecture genuinely separates it from the pack for editing. Arena ELO 1513 single-edit, 1464 multi-edit — #1 on both. The 16-reference capability is the killer feature: GPT2 REASONS across references rather than blending styles — feed product shot + lifestyle scene + model reference and it composites with correct lighting/shadows/perspective. Previously required a retoucher. Flux Kontext Max still wins surgical single-element edits with pixel preservation. Nano Banana Pro still wins photoreal portrait retouching. GPT2 uniquely wins multi-reference composition and text-involved edits.', bestFor: ['multi-reference compositing: product + lifestyle + model reference → coherent output', 'character consistency across series (mascots, protagonists across 20+ frames)', 'product catalogs with consistent SKUs, readable ingredient lists', 'apparel try-on: garment + model refs across body types', 'text-heavy edits: replacing copy in existing images', 'UI mockup iteration — "add dark mode" with layout awareness', 'style transfer preserving subject identity'], weaknesses: ['precise targeted edits drift — Flux Kontext Max measurably more surgical', 'font preservation weaker than Flux', 'handwritten text edits unreliable', 'brand-logo reproduction across edits flaky', 'Thinking Mode latency (15-30s) makes iterative editing sluggish', 'scaling to 16 refs unverified at max — diminishing returns likely ~6-8', 'real-person identity edits platform-restricted'], promptTechniques: ['reference images as "image 1", "image 2" in prompt — model binds semantic roles', 'explicit role labels beat ordinals: "using product in image 1, scene from image 2, lit to match image 3"', 'preservation: "keep [X] unchanged" more reliable than hoping for minimal-change', 'surgical edits: "change only the text on the sign, preserve all other pixels"', 'conversational iteration carries context in Thinking Mode', 'character consistency: generate frame 1 fully, then "same character, new scene"'], communityInsights: ['multi-reference reasoning is most-praised differentiator across WaveSpeedAI, fal.ai, ImagesPlatform, Replicate', 'Flux Kontext Max outperforms on precision edits — corroborated by 200+ scenario test (LaoZhang-AI) and Replicate comparison', 'corroborated across 3+ sources: text within edits works, fonts drift — GPT2 to add/change copy, accept typography needs post', 'unverified community: 16 refs produces diminishing returns around 6-8 — single source', 'Figma/Canva/Adobe Firefly integration at launch means GPT2 edit is default I2I backend for major design tools'], costEfficiency: '8 cr with up to 16 inputs + multi-ref reasoning is cheapest access to studio-retoucher workflow. Flux Kontext Max is 2-4x cost per edit. Rule: 8 cr GPT2 I2I for composition/combination, Flux for sniper edits.', comparedTo: { 'gpt4o': 'GPT-4o retires May 12, 2026 — deprecated', 'nano-banana-pro': 'NBP faster and cleaner for photoreal single-subject retouching. GPT2 wins multi-reference, text, compositional reasoning', 'nano-banana-2': 'NB2 not in same category for serious editing — speed/cost T2I tool', 'flux-kontext-max': 'Complements, not substitutes. Flux wins font/style preservation, single-element surgical edits, identity consistency. GPT2 wins multi-reference composition, text edits, conversational iteration, layout reasoning. Use both', 'gpt-image/1.5-image-to-image': '16-reference capability alone justifies migration; 1.5 multi-ref handling noticeably weaker' }, lastResearched: '2026-04-22', sources: ['https://openai.com/index/introducing-chatgpt-images-2-0/', 'https://fal.ai/models/openai/gpt-image-2/edit', 'https://wavespeed.ai/blog/posts/introducing-openai-gpt-image-2-edit-on-wavespeedai/', 'https://replicate.com/blog/compare-image-editing-models', 'https://blog.laozhang.ai/model-comparison/flux-kontext-max-vs-gpt-image-1-comparison-2025/'] },
    type: 'market',
    apiModel: 'gpt-image-2-image-to-image',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '5:4', '9:16', '21:9', '16:9', '4:3', '3:2', '4:5', '3:4', '2:3'],
    options: {
      nsfw_checker: { type: 'boolean', default: false },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio || 'auto' };
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },

  // GPT Image 2.6 (Nov 2026) — Flare (fast) / Sunburst (premium) are token-billed; Economy is 5 cr flat @1K and can output GIF.
  'gpt-image-2-6/flare-text-to-image': {
    name: 'GPT Image 2.6 Flare',
    description: 'NEW (Nov 2026) — OpenAI GPT Image 2.6 Flare: fast default tier. 1K/2K/4K, 16 aspect ratios incl. 2:1, 3:1, 9:21, transparent background, PNG/JPEG/WebP. TOKEN-billed (5,400 cr per 1M output tokens): live ~6.1 cr @1K, ~8.2 @2K, ~17.5 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'transparent-background', '4k', 'latest', 'new', 'concept-art', 'game-art', 'fast'],
    type: 'market',
    apiModel: 'gpt-image-2-6/flare-text-to-image',
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '2:1', '1:2', '21:9', '9:21', '3:1', '1:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '~6.1 / ~8.2 / ~17.5 cr (token-billed)' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K' };
      if (opts.background) input.background = opts.background;
      if (opts.output_format) input.output_format = opts.output_format;
      return input;
    },
  },
  'gpt-image-2-6/flare-image-to-image': {
    name: 'GPT Image 2.6 Flare (img2img)',
    description: 'NEW (Nov 2026) — OpenAI GPT Image 2.6 Flare: fast default tier. Up to 16 reference images. 1K/2K/4K, 16 aspect ratios incl. 2:1, 3:1, 9:21, transparent background, PNG/JPEG/WebP. TOKEN-billed (5,400 cr per 1M output tokens): live ~6.1 cr @1K, ~8.2 @2K, ~17.5 @4K; reference images add input tokens (1K edit with one ref: 10.1 cr).',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'transparent-background', '4k', 'latest', 'new', 'editing', 'multi-reference', 'composition', 'fast'],
    type: 'market',
    apiModel: 'gpt-image-2-6/flare-image-to-image',
    requiresImage: true,
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '2:1', '1:2', '21:9', '9:21', '3:1', '1:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '~6.1 / ~8.2 / ~17.5 cr (token-billed)' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, input_urls: (imageUrls || []).slice(0, 16), aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K' };
      if (opts.background) input.background = opts.background;
      if (opts.output_format) input.output_format = opts.output_format;
      return input;
    },
  },
  'gpt-image-2-6/sunburst-text-to-image': {
    name: 'GPT Image 2.6 Sunburst',
    description: 'NEW (Nov 2026) — OpenAI GPT Image 2.6 Sunburst: premium tier — tighter control, more polished output. 1K/2K/4K, 16 aspect ratios incl. 2:1, 3:1, 9:21, transparent background, PNG/JPEG/WebP. TOKEN-billed (5,400 cr per 1M output tokens): live ~6.1 cr @1K, ~8.2 @2K, ~17.5 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'transparent-background', '4k', 'latest', 'new', 'concept-art', 'game-art', 'premium'],
    type: 'market',
    apiModel: 'gpt-image-2-6/sunburst-text-to-image',
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '2:1', '1:2', '21:9', '9:21', '3:1', '1:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '~6.1 / ~8.2 / ~17.5 cr (token-billed)' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K' };
      if (opts.background) input.background = opts.background;
      if (opts.output_format) input.output_format = opts.output_format;
      return input;
    },
  },
  'gpt-image-2-6/sunburst-image-to-image': {
    name: 'GPT Image 2.6 Sunburst (img2img)',
    description: 'NEW (Nov 2026) — OpenAI GPT Image 2.6 Sunburst: premium tier — tighter control, more polished output. Up to 16 reference images. 1K/2K/4K, 16 aspect ratios incl. 2:1, 3:1, 9:21, transparent background, PNG/JPEG/WebP. TOKEN-billed (5,400 cr per 1M output tokens): live ~6.1 cr @1K, ~8.2 @2K, ~17.5 @4K; reference images add input tokens (1K edit with one ref: 10.1 cr).',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'transparent-background', '4k', 'latest', 'new', 'editing', 'multi-reference', 'composition', 'premium'],
    type: 'market',
    apiModel: 'gpt-image-2-6/sunburst-image-to-image',
    requiresImage: true,
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '2:1', '1:2', '21:9', '9:21', '3:1', '1:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '~6.1 / ~8.2 / ~17.5 cr (token-billed)' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, input_urls: (imageUrls || []).slice(0, 16), aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K' };
      if (opts.background) input.background = opts.background;
      if (opts.output_format) input.output_format = opts.output_format;
      return input;
    },
  },
  'gpt-image-2-6/economy-text-to-image': {
    name: 'GPT Image 2.6 Economy',
    description: 'NEW (Nov 2026) — the same GPT Image 2.6 model through kie\'s economy channel: 5 cr flat per 1K image (1K only), 8 aspect ratios, transparent background. Can also return an animated GIF (output_format="gif", frame_count 4-64, frame_duration_ms 20-2000) — ⚠️ GIF mode failed upstream at launch (0 cr).',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'transparent-background', 'budget', 'animation', 'latest', 'new'],
    type: 'market',
    apiModel: 'gpt-image-2-6/economy-text-to-image',
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '16:9', '9:16', '3:2', '2:3', '21:9', '4:3'],
    options: {
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'gif'], default: 'png', description: 'gif = animated (sprite-style) output' },
      frame_count: { type: 'string', enum: ['auto', '4', '9', '16', '25', '36', '64'], description: 'GIF only' },
      frame_duration_ms: { type: 'number', min: 20, max: 2000, description: 'GIF only — ms per frame (rounded to 10)' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      if ((opts.frame_count || opts.frame_duration_ms) && opts.output_format !== 'gif') throw new Error('gpt-image-2-6/economy: frame_count / frame_duration_ms need output_format="gif"');
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      for (const k of ['background', 'output_format', 'frame_count', 'frame_duration_ms']) if (opts[k] !== undefined) input[k] = opts[k];
      return input;
    },
  },
  'gpt-image-2-6/economy-image-to-image': {
    name: 'GPT Image 2.6 Economy (img2img)',
    description: 'NEW (Nov 2026) — the same GPT Image 2.6 model through kie\'s economy channel: 5 cr flat per 1K image (1K only), 8 aspect ratios, transparent background. Can also return an animated GIF (output_format="gif", frame_count 4-64, frame_duration_ms 20-2000) — ⚠️ GIF mode failed upstream at launch (0 cr). ⚠️ At launch (2026-11-05) image-to-image failed upstream with "Internal Error" (0 cr) — retry later or use gpt-image-2-6/flare-image-to-image.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'transparent-background', 'budget', 'animation', 'latest', 'new', 'editing', 'multi-reference'],
    type: 'market',
    apiModel: 'gpt-image-2-6/economy-image-to-image',
    requiresImage: true,
    maxPromptChars: 20000,
    aspectRatios: ['auto', '1:1', '16:9', '9:16', '3:2', '2:3', '21:9', '4:3'],
    options: {
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto' },
      output_format: { type: 'string', enum: ['png', 'gif'], default: 'png', description: 'gif = animated (sprite-style) output' },
      frame_count: { type: 'string', enum: ['auto', '4', '9', '16', '25', '36', '64'], description: 'GIF only' },
      frame_duration_ms: { type: 'number', min: 20, max: 2000, description: 'GIF only — ms per frame (rounded to 10)' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      if ((opts.frame_count || opts.frame_duration_ms) && opts.output_format !== 'gif') throw new Error('gpt-image-2-6/economy: frame_count / frame_duration_ms need output_format="gif"');
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      if (imageUrls?.length) input.input_urls = imageUrls.slice(0, 16);
      for (const k of ['background', 'output_format', 'frame_count', 'frame_duration_ms']) if (opts[k] !== undefined) input[k] = opts[k];
      return input;
    },
  },

  // GPT Image 2.5 (Sept 2026) — Flare = fast default, Sunburst = premium. Priced 6/10/16 cr (1K/2K/4K) for both.
  'gpt-image-2-5/flare-text-to-image': {
    name: 'GPT Image 2.5 Flare',
    description: 'NEW (Sept 2026) — OpenAI GPT Image 2.5 Flare: fast default tier — lower latency, built for social/product/high-volume work. 1K/2K/4K + transparent background. 6 cr @1K, 10 @2K, 16 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'latest', 'new', 'transparent-background', '4k', 'architecture', 'concept-art', 'game-art', 'fast'],
    type: 'market',
    apiModel: 'gpt-image-2-5-flare-text-to-image',
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', '27:16', '16:27', '9:8', '8:9'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1K 6 cr, 2K 10 cr, 4K 16 cr. 27:16/16:27/9:8/8:9 are 1K-only' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto', description: 'transparent = real alpha channel PNG' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      if (opts.resolution) input.resolution = opts.resolution;
      if (opts.background) input.background = opts.background;
      return input;
    },
  },
  'gpt-image-2-5/flare-image-to-image': {
    name: 'GPT Image 2.5 Flare (img2img)',
    description: 'NEW (Sept 2026) — OpenAI GPT Image 2.5 Flare (img2img, up to 16 refs): fast default tier — lower latency, built for social/product/high-volume work. 1K/2K/4K + transparent background. 6 cr @1K, 10 @2K, 16 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'latest', 'new', 'transparent-background', '4k', 'editing', 'multi-reference', 'composition', 'fast'],
    type: 'market',
    apiModel: 'gpt-image-2-5-flare-image-to-image',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', '27:16', '16:27', '9:8', '8:9'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1K 6 cr, 2K 10 cr, 4K 16 cr. 27:16/16:27/9:8/8:9 are 1K-only' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto', description: 'transparent = real alpha channel PNG' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio || 'auto' };
      if (opts.resolution) input.resolution = opts.resolution;
      if (opts.background) input.background = opts.background;
      return input;
    },
  },
  'gpt-image-2-5/sunburst-text-to-image': {
    name: 'GPT Image 2.5 Sunburst',
    description: 'NEW (Sept 2026) — OpenAI GPT Image 2.5 Sunburst: premium tier — tighter control and more polished output for campaign/branded/production assets. 1K/2K/4K + transparent background. 6 cr @1K, 10 @2K, 16 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'latest', 'new', 'transparent-background', '4k', 'architecture', 'concept-art', 'game-art', 'premium'],
    type: 'market',
    apiModel: 'gpt-image-2-5-sunburst-text-to-image',
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', '27:16', '16:27', '9:8', '8:9'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1K 6 cr, 2K 10 cr, 4K 16 cr. 27:16/16:27/9:8/8:9 are 1K-only' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto', description: 'transparent = real alpha channel PNG' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      if (opts.resolution) input.resolution = opts.resolution;
      if (opts.background) input.background = opts.background;
      return input;
    },
  },
  'gpt-image-2-5/sunburst-image-to-image': {
    name: 'GPT Image 2.5 Sunburst (img2img)',
    description: 'NEW (Sept 2026) — OpenAI GPT Image 2.5 Sunburst (img2img, up to 16 refs): premium tier — tighter control and more polished output for campaign/branded/production assets. 1K/2K/4K + transparent background. 6 cr @1K, 10 @2K, 16 @4K.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning', 'latest', 'new', 'transparent-background', '4k', 'editing', 'multi-reference', 'composition', 'premium'],
    type: 'market',
    apiModel: 'gpt-image-2-5-sunburst-image-to-image',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9', '27:16', '16:27', '9:8', '8:9'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1K 6 cr, 2K 10 cr, 4K 16 cr. 27:16/16:27/9:8/8:9 are 1K-only' },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], default: 'auto', description: 'transparent = real alpha channel PNG' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio || 'auto' };
      if (opts.resolution) input.resolution = opts.resolution;
      if (opts.background) input.background = opts.background;
      return input;
    },
  },

  // GPT Image 1.5
  'gpt-image/1.5-text-to-image': {
    name: 'GPT Image 1.5',
    description: 'GPT Image 1.5 with improved prompt adherence and quality tiers',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2'],
    options: {
      quality: { type: 'string', enum: ['medium', 'high'], default: 'medium' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, aspect_ratio: aspectRatio, quality: opts.quality || 'medium' };
    },
  },
  'gpt-image/1.5-image-to-image': {
    name: 'GPT Image 1.5 (img2img)',
    description: 'GPT Image 1.5 image-to-image editing with reasoning',
    capabilities: ['editing', 'style-transfer', 'text-rendering', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2'],
    requiresImage: true,
    options: {
      quality: { type: 'string', enum: ['medium', 'high'], default: 'medium' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio, quality: opts.quality || 'medium' };
    },
  },

  // Grok Imagine
  'grok-imagine/text-to-image': {
    name: 'Grok Imagine',
    description: 'Fast general-purpose image generation with Grok reasoning',
    capabilities: ['photorealistic', 'illustration', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2', '16:9', '9:16'],
    buildInput(prompt, aspectRatio) {
      return { prompt, aspect_ratio: aspectRatio };
    },
  },
  'grok-imagine/image-to-image': {
    name: 'Grok Imagine (img2img)',
    description: 'Image-to-image editing with Grok reasoning',
    capabilities: ['editing', 'style-transfer', 'reasoning'],
    type: 'market',
    aspectRatios: [],
    requiresImage: true,
    buildInput(prompt, _ar, imageUrls) {
      return { prompt, image_urls: imageUrls };
    },
  },
  'grok-imagine-image-2-0/text-to-image': {
    name: 'Grok Imagine Image 2.0',
    description: 'NEW (Aug 7, 2026) — xAI\'s editing-first image model, #2 on both Arena text-to-image AND image-edit leaderboards (behind only gpt-image-2). 4 cr (empirical). Unique on kie: its Task ID chains into grok_segment_map (FREE, returns NAMED regions) → grok_image_edit (4 cr, region-targeted via mask_indexs) — semantic surgical editing without drawing masks. Trained on photography/design/illustration with a typography+layout emphasis. xAI\'s own API is still "coming soon" — kie is early.',
    capabilities: ['photorealistic', 'illustration', 'editing', 'text-rendering', 'design', 'segmentation', 'latest', 'new', 'budget'],
    research: { verdict: 'xAI shipped Image 2.0 on August 7, 2026 as the Quality Mode on grok.com/imagine and the mobile apps, built around editing as a first-class capability rather than a bolt-on. xAI reports #2 in the world on BOTH Arena text-to-image and image-edit leaderboards as of launch day, behind only OpenAI\'s gpt-image-2 — a rare dual placement. The differentiator is the edit workflow: segmentation that selects precise regions, a magic-wand that changes only what you point at, background removal with transparency export, multi-reference editing (up to 5 inputs consumer-side), and smart-resize across nine aspect ratios. Training emphasized photography, design, and illustration with attention to typography and layout. On kie the surface is three chained endpoints: text-to-image (4 cr, this entry), segment-map (FREE — returns NAMED regions with mask PNGs, e.g. {index:0,"red apple"},{index:1,"wooden table"}), and image-edit (4 cr — prompt + mask_indexs against the source task). Live-verified end-to-end 2026-08-14: generate → segment (0 cr) → background-only edit succeeded. Independent evaluation beyond the Arena ranking is thin one week post-launch; kie exposes T2I + segment + edit only (no background-removal or 5-image multi-ref endpoint yet), and the multi-ref/smart-resize consumer features are absent from the API surface. Note the source-task dependency: segment-map takes a task_id only, but image-edit gained an image_urls mode (Aug 2026, live-verified) that edits ANY uploaded image — whole-image instruction edits, no segmentation.', bestFor: ['semantic surgical edits — "change the background, keep the subject" — picked by region NAME, no mask drawing', 'iterative refinement loops: generate once (4 cr), segment free, edit only the offending region (4 cr) instead of regenerating', 'design/layout/typography-forward images (posters, cards, product shots) at 4 cr', 'multi-object scenes where per-object control matters — the segment map exposes every object', 'budget alternative to Flux Kontext Pro for targeted edits (a tenth of Kontext Pro\'s price)'], weaknesses: ['REGION-targeted editing (segment-map) only works on 2.0-generated task_ids; uploaded photos get whole-image instruction edits via image_urls (no per-region masks)', 'kie exposes 3 of the consumer feature set — no background-removal, no 5-image multi-reference, no smart-resize via API yet', 'launched Aug 7 — independent benchmarks beyond the Arena ranking are scarce', 'edit results are new full images (resultUrls), not layered/transparent outputs', 'still #2 to gpt-image-2 on both boards; for absolute top text rendering use gpt-image/2-text-to-image'], promptTechniques: ['T2I: describe subject + setting + composition + design intent in prose; typography prompts ("poster with headline text: ...") play to its training', 'edit chain: run grok_segment_map first and read the region NAMES, then target mask_indexs by name — do not guess indices', 'edit prompts should describe the desired end state of the masked region and say what to preserve ("...keep the apple unchanged")', 'iterate on the SAME source task_id — each edit is 4 cr, cheaper than regenerating', 'aspect_ratio: 1:1, 2:3, 3:2, 16:9, 9:16 (docs enum) — set at generation time'], communityInsights: ['xAI: "#2 in the world" on Arena T2I and image-edit at launch — but the arena entries are the consumer "quality" mode; kie routes the same 2.0 model', 'launch coverage universally leads with editing (magic wand, segmentation, background removal) rather than raw generation quality', 'API access was "coming soon, no date" from xAI at launch — kie shipped it within days, so kie may be ahead of the official API'], costEfficiency: '4 cr per generation and 4 cr per edit, segment-map free (empirical 2026-08-14 — 4.0 + 0.0 + 4.0 exactly). A generate→segment→edit loop is 8 cr total vs. ~10 cr for a single flux-kontext-pro edit, and the free segmentation makes multi-round refinement unusually cheap. Same price as Grok 1.x T2I for a much stronger model — no reason to use grok-imagine/text-to-image over this.', comparedTo: { 'grok-imagine/text-to-image': 'Same 4 cr; 2.0 is the successor with far stronger quality (#2 Arena) and the segment/edit chain — prefer 2.0.', 'flux-kontext-pro': 'Kontext edits UPLOADED photos with text instructions (no segmentation) at ~10 cr; Grok 2.0 edits its own generations by named region at 4 cr. Different starting points — Kontext for existing photos, Grok 2.0 for generate-then-refine.', 'gpt-image/2-text-to-image': 'gpt-image-2 is #1 on both Arena boards and better for dense text; Grok 2.0 is #2 at a fraction of the price with the free segment map.', 'nano-banana-pro': 'NB Pro is the reasoning/complex-prompt king and edits uploads via multi-image composition; Grok 2.0 wins on cheap region-targeted refinement of its own output.' }, lastResearched: '2026-08-14', sources: ['https://www.unite.ai/xai-ships-grok-imagine-image-2-0-with-precise-editing-and-a-top-arena-ranking/', 'https://www.testingcatalog.com/xai-launches-imagine-image-2-0-in-grok-quality-mode/', 'https://docs.kie.ai/market/grok-imagine-image-2-0/text-to-image', 'https://docs.kie.ai/market/grok-imagine-image-2-0/segment-map', 'https://docs.kie.ai/market/grok-imagine-image-2-0/image-edit'] },
    type: 'market',
    apiModel: 'grok-imagine-image-2-0/text-to-image',
    aspectRatios: ['1:1', '2:3', '3:2', '16:9', '9:16'],
    buildInput(prompt, aspectRatio) {
      return { prompt, aspect_ratio: aspectRatio };
    },
  },

  // Flux 2
  'flux-2/pro-text-to-image': {
    name: 'Flux 2 Pro',
    description: 'High-quality Flux 2 generation with optional 2K resolution',
    capabilities: ['photorealistic', 'illustration', 'text-rendering'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, resolution: opts.resolution || '1K' };
    },
  },
  'flux-2/pro-image-to-image': {
    name: 'Flux 2 Pro (img2img)',
    description: 'Flux 2 Pro image-to-image with resolution control',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', 'auto'],
    requiresImage: true,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio, resolution: opts.resolution || '1K' };
    },
  },
  'flux-2/flex-text-to-image': {
    name: 'Flux 2 Flex',
    description: 'Flexible Flux 2 with broad style support',
    capabilities: ['photorealistic', 'illustration'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, resolution: opts.resolution || '1K' };
    },
  },
  'flux-2/flex-image-to-image': {
    name: 'Flux 2 Flex (img2img)',
    description: 'Flux 2 Flex image editing',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', 'auto'],
    requiresImage: true,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, input_urls: imageUrls, aspect_ratio: aspectRatio, resolution: opts.resolution || '1K' };
    },
  },

  // Flux 3 Klein (Oct 2026, #121)
  'flux-3/klein-text-to-image': {
    name: 'FLUX 3 Klein',
    description: 'NEW (Oct 2026) — Black Forest Labs FLUX 3 Klein, the cheapest image model on kie: 1.6 / 2.5 / 6.5 cr at 1K / 2K / 4K, 9 aspect ratios incl. 21:9 / 9:21. enhance_prompt (on by default) has kie rewrite the prompt into a fuller description.',
    capabilities: ['photorealistic', 'illustration', 'budget', 'latest', 'new'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9', '9:21'],
    maxPromptChars: 5000,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1.6 / 2.5 / 6.5 cr' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
      enhance_prompt: { type: 'boolean', default: true, description: 'kie rewrites the prompt before generating; false keeps it literal' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || '1:1', resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.enhance_prompt !== undefined) input.enhance_prompt = opts.enhance_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      return input;
    },
  },
  'flux-3/klein-edit-image': {
    name: 'FLUX 3 Klein Edit',
    description: 'NEW (Oct 2026) — FLUX 3 Klein instruction editing with up to 10 reference images (refs are free). 1.6 / 2.5 / 6.5 cr at 1K / 2K / 4K; aspect_ratio auto matches the first image.',
    capabilities: ['editing', 'style-transfer', 'multi-reference', 'budget', 'latest', 'new'],
    type: 'market',
    aspectRatios: ['auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9', '9:21'],
    maxPromptChars: 5000,
    requiresImage: true,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '1.6 / 2.5 / 6.5 cr' },
      output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' },
      enhance_prompt: { type: 'boolean', default: true, description: 'kie rewrites the instruction before editing (intent preserved); false keeps it literal' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_urls: imageUrls.slice(0, 10), aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.enhance_prompt !== undefined) input.enhance_prompt = opts.enhance_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      return input;
    },
  },

  // Seedream (ByteDance)
  'bytedance/seedream': {
    name: 'Seedream 3.0',
    description: 'Seedream 3.0 with fine control via guidance scale',
    capabilities: ['photorealistic', 'illustration', 'anime'],
    type: 'market',
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      guidance_scale: { type: 'number', min: 1, max: 10, default: 2.5 },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, ...opts };
    },
  },
  'bytedance/seedream-v4-text-to-image': {
    name: 'Seedream 4.0',
    description: 'Seedream 4.0 with up to 4K and multi-image output',
    capabilities: ['photorealistic', 'illustration', 'anime', 'text-rendering'],
    type: 'market',
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_3_2', 'portrait_16_9', 'landscape_4_3', 'landscape_3_2', 'landscape_16_9', 'landscape_21_9'],
    options: {
      image_resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' },
      max_images: { type: 'number', min: 1, max: 6, default: 1 },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, ...opts };
    },
  },
  'bytedance/seedream-v4-edit': {
    name: 'Seedream 4.0 Edit',
    description: 'Seedream 4.0 image editing with multi-image',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_3_2', 'portrait_16_9', 'landscape_4_3', 'landscape_3_2', 'landscape_16_9', 'landscape_21_9'],
    options: {
      image_resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' },
      max_images: { type: 'number', min: 1, max: 6, default: 1 },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_urls: imageUrls, image_size: aspectRatio, ...opts };
    },
  },
  'seedream/4.5-text-to-image': {
    name: 'Seedream 4.5',
    description: 'Seedream 4.5 with high-quality 4K option. Strong at 3D renders and game art.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', '3d-render', 'game-art', 'concept-art'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    options: {
      quality: { type: 'string', enum: ['basic', 'high'], default: 'basic', description: 'basic=2K, high=4K' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, quality: opts.quality || 'basic' };
    },
  },
  'seedream/4.5-edit': {
    name: 'Seedream 4.5 Edit',
    description: 'Seedream 4.5 image editing',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    options: {
      quality: { type: 'string', enum: ['basic', 'high'], default: 'basic' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_urls: imageUrls, aspect_ratio: aspectRatio, quality: opts.quality || 'basic' };
    },
  },

  // Google Imagen
  'google/imagen4': {
    name: 'Imagen 4',
    description: 'Google Imagen 4 standard quality with negative prompts',
    capabilities: ['photorealistic', 'illustration', 'text-rendering'],
    type: 'market',
    aspectRatios: ['1:1', '16:9', '9:16', '3:4', '4:3'],
    options: {
      negative_prompt: { type: 'string' },
      seed: { type: 'string' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, ...opts };
    },
  },
  'google/imagen4-fast': {
    name: 'Imagen 4 Fast',
    description: 'Imagen 4 with fast generation and multi-image output',
    capabilities: ['photorealistic', 'illustration'],
    type: 'market',
    aspectRatios: ['1:1', '16:9', '9:16', '3:4', '4:3'],
    options: {
      negative_prompt: { type: 'string' },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, ...opts };
    },
  },
  'google/imagen4-ultra': {
    name: 'Imagen 4 Ultra',
    description: 'Highest quality Imagen 4 for premium output',
    capabilities: ['photorealistic', 'illustration', 'text-rendering'],
    type: 'market',
    aspectRatios: ['1:1', '16:9', '9:16', '3:4', '4:3'],
    options: {
      negative_prompt: { type: 'string' },
      seed: { type: 'string' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, ...opts };
    },
  },

  // Google Nano Banana (Gemini-based)
  'google/nano-banana': {
    name: 'Nano Banana (Gemini)',
    description: 'Gemini-based generation with broad aspect ratio support',
    capabilities: ['photorealistic', 'illustration', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '9:16', '16:9', '3:4', '4:3', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
    options: {
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, output_format: opts.output_format || 'png' };
    },
  },
  'google/nano-banana-edit': {
    name: 'Nano Banana Edit',
    description: 'Gemini-based image editing with reasoning',
    capabilities: ['editing', 'reasoning'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['1:1', '9:16', '16:9', '3:4', '4:3', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
    options: {
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_urls: imageUrls, image_size: aspectRatio, output_format: opts.output_format || 'png' };
    },
  },
  'nano-banana-2': {
    name: 'Nano Banana 2',
    description: '#1 ranked image model (Arena + ArtificialAnalysis). Gemini 3.1 Flash — 4K, web search, 14 ref images. kie raised it to 8 cr @1K (12 @2K, 18 @4K) in Oct 2026; for cheap/fast work use nano-banana-2-1 (4 cr, ~13s).',
    capabilities: ['photorealistic', 'illustration', 'reasoning', 'text-rendering', 'architecture', 'product-photography'],
    research: { verdict: 'Current #1 ranked text-to-image model on Arena and ArtificialAnalysis. Gemini 3.1 Flash delivers near-Pro quality at Flash speed for a third of Pro\'s price. 3-5s generation, 4K output, 94% text accuracy, 14 reference images. Best value in AI image generation. Not absolute best at artistic flair (Midjourney) or photorealism (Flux 2 Max) but best all-rounder for production work.', bestFor: ['high-volume marketing asset production', 'e-commerce product photography', 'text-heavy graphics (94% text accuracy)', 'character-consistent content (up to 5 chars + 14 objects)', 'rapid iteration via conversational editing', 'budget-conscious teams needing 4K at scale'], weaknesses: ['complex multi-person scenes still struggle', 'character consistency not always perfect with extreme pose changes', 'aggressive safety filters — 64% of users hit blocks', 'artistic quality lags behind Midjourney', 'iterative editing degrades after 3-4 rounds', 'peak-hour server strain causes quality drops'], promptTechniques: ['use narrative paragraphs NOT keyword lists', 'structure: Style + Subject + Setting + Action + Composition', 'wrap text in quotes + describe typography style', 'use photographic language: "85mm portrait lens", "macro shot"', 'include ALL ref images in single call with relationship markers', 'limit editing to 2-3 rounds max'], communityInsights: ['#1 on Arena and ArtificialAnalysis leaderboards March 2026', '200M+ images generated across Nano Banana family', 'marketing teams report 80% reduction in design costs', 'web search grounding enables real-time product/event references', 'Google confirmed full commercial rights — you own generated images'], costEfficiency: 'Good, no longer the cheapest: 8 cr @1K since Oct 2026 (was 4; live charge 2026-10-07), a third of Nano Banana Pro. Nano Banana 2.1 is now the 4 cr option. For the #1 ranked model, this is remarkable value.', comparedTo: { 'gpt4o': 'GPT-4o slower (20-120s vs 3-5s) and 50% more expensive. GPT wins complex compositional prompts; NB2 wins speed, cost, editing.', 'nano-banana-pro': 'Pro costs 3x more (24 cr). Pro has World Simulator reasoning for complex scenes. NB2 is better default for 80% of use cases.', 'flux-2/pro-text-to-image': 'Flux 2 leads pure photorealism. NB2 has better text rendering and is faster.' }, lastResearched: '2026-04-19', sources: ['https://deepmind.google/models/model-cards/gemini-3-1-flash-image/', 'https://www.latent.space/p/ainews-nano-banana-2-aka-gemini-31', 'https://pxz.ai/blog/nano-banana-vs-top-ai-image-generators-complete-2026'] },
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '8 / 12 / 18 cr' },
      output_format: { type: 'string', enum: ['png', 'jpg'], default: 'jpg' },
      google_search: { type: 'boolean', default: false },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio, ...opts };
      if (imageUrls?.length) input.image_input = imageUrls;
      return input;
    },
  },
  'nano-banana-2-1': {
    name: 'Nano Banana 2.1',
    description: 'NEW (Oct 2026) — Google Nano Banana 2.1: the new 4 cr Nano Banana. 4 / 6 / 9 cr at 1K / 2K / 4K, ~13s, up to 10 reference images, 15 aspect ratios incl. 1:8 / 8:1 banners. Half NB2\'s price at ~4x the speed; NB2 keeps 14 refs, web search and slightly richer detail.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'editing', 'multi-reference', 'product-photography', 'budget', 'latest', 'new'],
    research: { verdict: 'Nano Banana 2.1 reached kie in October 2026 at 4/6/9 cr (1K/2K/4K) — the same day kie doubled Nano Banana 2 to 8/12/18. Same request surface as NB2 (prompt, image_input, aspect_ratio incl. extreme 1:8/8:1, resolution, output_format) but max 10 references (NB2: 14) and no documented web-search grounding. Live 2026-10-07: 1K 4.0 cr in ~13-17s vs NB2 8.0 cr in ~40-60s on the same prompt; both rendered the sign text "FLUVIUS CAFÉ" correctly; NB2 showed richer scene detail, 2.1 a cleaner composition. Reference editing and 1:8 worked.', bestFor: ['drafts and volume work where NB2 used to be the 4 cr default', 'fast iteration (~13s)', 'reference-driven edits with up to 10 images', 'extreme banner ratios (1:8, 8:1)'], weaknesses: ['10 refs max (NB2 14)', 'no web-search grounding documented', 'slightly less scene richness than NB2 in a first comparison'], costEfficiency: '4 cr @1K, 6 @2K, 9 @4K (published; 1K and 2K confirmed live 2026-10-07).', comparedTo: { 'nano-banana-2': 'Half the price, ~4x faster; NB2 for 11-14 refs, web search or maximum detail.', 'nano-banana-2-lite': 'Lite is 1K-only at the same 4 cr; 2.1 adds 2K/4K, refs and better detail.' }, lastResearched: '2026-10-07', sources: ['https://docs.kie.ai/market/google/nanobanana-2-1', 'https://kie.ai/nano-banana-2-1'] },
    type: 'market',
    apiModel: 'nano-banana-2-1',
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
    maxPromptChars: 20000,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', description: '4 / 6 / 9 cr' },
      output_format: { type: 'string', enum: ['png', 'jpg'], default: 'jpg' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K', output_format: opts.output_format || 'jpg' };
      if (imageUrls?.length) input.image_input = imageUrls.slice(0, 10);
      return input;
    },
  },
  'nano-banana-3': {
    name: 'Nano Banana 3',
    description: 'NEW (Dec 2026) — Google Nano Banana 3: 4 / 6 / 9 / 18 cr at 1K / 2K / 4K / 8K. Up to 14 references (10 objects + 4 characters), 15 aspect ratios incl. 1:8 / 8:1, native transparent or opaque background, a reference video (video_url: YouTube or MP4/MOV/WebM), and mask inpainting (mask_url). Same 1K-4K price as Nano Banana 2.1, plus an 8K tier.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'editing', 'multi-reference', 'inpainting', 'transparent-background', 'product-photography', 'high-resolution', 'latest', 'new'],
    type: 'market',
    apiModel: 'nano-banana-3',
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
    maxPromptChars: 20000,
    research: { verdict: 'Nano Banana 3 reached kie in December 2026 at 4 / 6 / 9 / 18 cr (1K / 2K / 4K / 8K) — the 1K-4K prices of Nano Banana 2.1 with an 8K tier on top. The request surface adds three things to the family: background (auto / transparent / opaque, real alpha PNG or WebP), video_url (a public YouTube link or a video file as a reference) and mask_url (PNG inpaint mask, white = change). Up to 14 references: 10 high-fidelity objects + 4 characters. Not yet live-tested in this MCP; prices are kie\'s published rates.', bestFor: ['the Nano Banana default when transparent assets, masked edits or 8K are needed', 'product / sticker / icon cut-outs with a real alpha channel', 'frames drawn from a reference video', 'reference-driven edits with up to 14 images'], weaknesses: ['8K is slower', 'mask_url needs aspect_ratio auto, no transparent/opaque background and no video_url', 'not yet measured live on kie'], costEfficiency: '4 cr @1K, 6 @2K, 9 @4K, 18 @8K (published, not live-verified 2026-12-14).', comparedTo: { 'nano-banana-2-1': 'Same 1K-4K price; NB3 adds 8K, 14 refs, transparent background, video reference and masks.', 'nano-banana-2': 'NB3 is half of NB2\'s 8 / 12 / 18 cr and adds 8K.' }, lastResearched: '2026-12-14', sources: ['https://docs.kie.ai/market/google/nano-banana-3', 'https://kie.ai/nano-banana-3'] },
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K', '8K'], default: '1K', description: '4 / 6 / 9 / 18 cr' },
      background: { type: 'string', enum: ['auto', 'transparent', 'opaque'], default: 'auto', description: 'transparent = alpha PNG (or WebP); describe only the subject. References must be PNG/JPEG when not auto' },
      output_format: { type: 'string', enum: ['auto', 'png', 'jpeg', 'jpg', 'webp'], default: 'auto', description: 'auto = JPEG usually, PNG with a transparent background' },
      video_url: { type: 'string', description: 'Optional reference video: public YouTube link or MP4/MOV/WebM URL (≤ 100 MB, ≤ 10 min). Not with mask_url' },
      mask_url: { type: 'string', description: 'Optional inpaint mask (PNG, same size as the first image; white = change, black = keep). Needs image_urls (first = image to edit, ≤ 13), aspect_ratio auto, background auto, no video_url' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const ar = aspectRatio || 'auto';
      const bg = opts.background || 'auto';
      if (opts.mask_url) {
        if (!imageUrls?.length) throw new Error('nano-banana-3 mask_url needs the image to edit in image_urls (first image)');
        if (ar !== 'auto') throw new Error('nano-banana-3 mask_url needs aspect_ratio "auto"');
        if (bg !== 'auto') throw new Error('nano-banana-3 mask_url cannot be combined with a transparent or opaque background');
        if (opts.video_url) throw new Error('nano-banana-3 mask_url cannot be combined with video_url');
      }
      const input = { prompt, aspect_ratio: ar, resolution: opts.resolution || '1K' };
      if (imageUrls?.length) input.image_input = imageUrls.slice(0, opts.mask_url ? 13 : 14);
      if (bg !== 'auto') input.background = bg;
      for (const k of ['output_format', 'video_url', 'mask_url']) if (opts[k] !== undefined) input[k] = opts[k];
      return input;
    },
  },
  'nano-banana-2-lite': {
    name: 'Nano Banana 2 Lite',
    description: 'NEW (June 30, 2026) — Gemini 3.1 Flash-Lite Image. ~4s generation, 1K-only, 4 cr (empirical — kie advertises 3). The drafting/high-volume tier of the NB2 family; replaces the original Nano Banana.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', 'product-photography', 'latest', 'new', 'budget'],
    research: { verdict: 'Google\'s speed/cost tier of the Nano Banana 2 family — officially Gemini 3.1 Flash-Lite Image, released June 30, 2026. Generates 1K-only images in ~4 seconds (roughly 2.7x faster than NB2) and surprisingly posts a higher reported T2I Arena Elo (1251) than Nano Banana Pro (1245) — though blind-preference Elo does not capture NB2\'s advantage on complex multi-object prompts, fine text, and high-res deliverables. Keeps the family\'s core strengths (prompt adherence, character consistency, in-image text, editing and multi-image composition in one call, SynthID watermark) but drops Search grounding, 2K/4K output, and async batch access. The 48-hours-post-launch verdict: an excellent drafting/high-volume tier and the official replacement for the original Nano Banana, but not a replacement for NB2 as the production default. Lite-specific data is still thin.', bestFor: ['high-volume, latency-sensitive pipelines: ad variants, e-commerce product images, social graphics at scale', 'fast visual drafting (4s round-trip) before finalizing on nano-banana-2 or Pro', 'real-time / interactive apps where 20s NB2 latency is too slow', 'prompt-based editing and multi-image composition on a budget', 'generating reference frames for image-to-video pipelines'], weaknesses: ['hard 1K resolution cap — no 2K/4K; unsuitable for print or large-format', 'weaker small-text rendering and infographic accuracy than NB2', 'no Google Search grounding', 'character-consistency wobbles across scene changes', 'complex edits (masked editing, major relighting) can produce artifacts', 'Lite-specific independent benchmarks scarce 2 days post-launch'], promptTechniques: ['family prompt style carries over: narrative paragraphs (Style + Subject + Setting + Action + Composition), not keyword lists', 'wrap desired in-image text in quotes and keep it LARGE — small text is the known failure mode', 'use as a draft loop: iterate cheaply, then re-run the winning prompt on nano-banana-2 at 2K/4K', 'keep compositions simple (1-2 subjects); route multi-character scenes to NB2/Pro', 'prefer simple global edits; avoid masked edits and dramatic relighting'], communityInsights: ['launch-day reception mixed: praised for speed/cost, questioned on quality-per-dollar (anecdotal, ~2 days old)', 'reported Arena Elo 1251 beats Nano Banana Pro (1245) in blind preference — provisional single-snapshot figure', 'Google positions it as the official successor to the original Nano Banana (gemini-2.5-flash-image): better, faster, cheaper', 'unverified single source: 88.2% usable-generation rate'], costEfficiency: 'Empirically 4 cr ($0.02) per 1K image (measured 2026-07-02 via balance delta — kie\'s site advertises 3 cr but the charge is 4). That is the SAME price as nano-banana-2, so on kie the economics are purely speed (~4s vs 3-20s), not cost. Still ~59% of Google\'s official $0.034.', comparedTo: { 'nano-banana-2': 'Same family, one tier down: ~4s vs 3-20s, 1K-only vs 4K, no Search grounding, weaker small text. NB2 stays the production default; Lite wins when latency or volume dominates.', 'nano-banana-pro': 'Pro (24 cr) wins every complex-composition and fine-detail test despite Lite\'s provisional Elo edge; opposite ends of the family.', 'z-image': 'z-image (3 cr) is the same price with no editing pedigree or text strength; Lite should beat it on prompt adherence and in-image text.', 'qwen/text-to-image': 'Qwen (3 cr) beats Lite on native 2K and CJK typography; Lite wins on speed, character consistency, and composition.' }, lastResearched: '2026-07-02', sources: ['https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-omni-flash-nano-banana-2-lite/', 'https://deepmind.google/models/gemini-image/flash-lite/', 'https://techcrunch.com/2026/06/30/google-introduces-a-faster-cheaper-image-generator-with-nano-banana-2-lite/', 'https://kie.ai/nano-banana-2-lite', 'https://www.buildfastwithai.com/blogs/nano-banana-2-lite-review-fastest-ai-image-generator-2026'] },
    type: 'market',
    maxPromptChars: 20000,
    aspectRatios: ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9', 'auto'],
    options: {},
    buildInput(prompt, aspectRatio, imageUrls) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto' };
      if (imageUrls?.length) input.image_urls = imageUrls.slice(0, 10);
      return input;
    },
  },
  'omnihuman-1-5/subject-detection': {
    name: 'OmniHuman 1.5 Subject Detection',
    description: 'FREE utility (creditsConsumed=0, verified live 2026-07-02) — detects up to 5 subjects in an image and returns mask images. Feed the masks to omnihuman-1-5 (mask_url) to control which subject speaks in multi-person scenes.',
    capabilities: ['utility', 'mask', 'avatar-prep'],
    research: { verdict: 'Companion utility for the OmniHuman 1.5 pipeline, mirroring BytePlus\'s official Subject Detection pre-step: pass a portrait image, get back mask images for each detected subject (up to 5). Functionally required for multi-person OmniHuman work — you pass the chosen mask(s) as mask_url in the omnihuman-1-5 call so the correct subject speaks. For single-person, front-facing portraits you can skip it entirely. kie also exposes omnihuman-1-5/human-identification (validates that an image contains a usable animatable subject before spending generation credits); we deliberately did not add a tool for it — OmniHuman itself fails fast with a clear error on unusable images, so the pre-check adds a roundtrip without saving meaningful cost.', bestFor: ['multi-person OmniHuman scenes: isolate each character, generate per-character clips with their audio', 'building conversation videos where different subjects speak in turn'], weaknesses: ['only useful as OmniHuman prep — not a general segmentation tool', 'image must be JPG/PNG ≤5MB, resolution under 4096x4096'], promptTechniques: ['no prompt needed — pass the portrait via image_urls', 'use a clear image where each subject is distinct'], communityInsights: ['mirrors the documented BytePlus Subject Recognition → Subject Detection → Video Generation workflow'], costEfficiency: 'FREE — a live run on 2026-07-02 reported creditsConsumed: 0. No reason not to use it before any multi-person OmniHuman generation.', comparedTo: { 'omnihuman-1-5': 'This is the prep step; omnihuman-1-5 consumes its mask output via mask_url.' }, lastResearched: '2026-07-02', sources: ['https://docs.kie.ai/market/omnihuman-1-5/subject-detection', 'https://docs.byteplus.com/en/docs/byteplus-vision/omnihuman1_5overview'] },
    type: 'market',
    requiresImage: true,
    options: {},
    buildInput(_prompt, _ar, imageUrls) {
      return { image_url: imageUrls?.[0] };
    },
  },
  'omnihuman-1-5/human-identification': {
    name: 'OmniHuman 1.5 Human Identification',
    description: 'NEW (Sept 2026) utility — checks whether a portrait contains a usable human / human-like / anthropomorphic subject before you spend credits on omnihuman-1-5. Pass one image (JPG/PNG <5MB, <4096px). FREE (verified live 2026-09-22) — returns a verdict (subject_status), no file.',
    capabilities: ['utility', 'avatar-prep'],
    type: 'market',
    requiresImage: true,
    options: {},
    buildInput(_prompt, _ar, imageUrls) {
      return { image_url: imageUrls?.[0] };
    },
  },
  'nano-banana-pro': {
    name: 'Nano Banana Pro',
    description: 'Gemini 3 Pro — ELO 1235. World Simulator reasoning for complex scenes. 94-96% text accuracy. April 2026: quality degradation reports.',
    capabilities: ['photorealistic', 'illustration', 'reasoning', 'text-rendering', 'product-photography'],
    research: { verdict: 'Premium Gemini model, ELO 1235 on LM Arena. Uses World Simulator reasoning that constructs internal scene representations before rendering. 94-96% text accuracy. However, April 2026 reports of silent quality degradation — infrastructure overload, quota issues, silent fallback to standard models. At 24 cr (3x NB2, 6x NB2.1), justify the premium. Worth it for complex multi-character narratives and when absolute quality matters.', bestFor: ['complex multi-character narrative scenes', 'highest-fidelity product visualization', 'character-driven content (up to 5 consistent characters)', 'professional editorial and advertising', 'complex compositions with precise lighting and spatial reasoning'], weaknesses: ['April 2026: widespread quality degradation reports', 'silent fallback to standard model when quota exhausts', 'infrastructure overload: quality normal morning, drops afternoon', 'automatic input compression loses detail', '6x cost of NB2 — hard to justify for most tasks', 'slower than NB2 (Pro vs Flash speed)'], promptTechniques: ['leverage World Simulator: describe physical properties, light interactions, spatial relationships', 'use conversational editing loop — Pro excels at iterative refinement (60-70% fewer regenerations)', 'assign names to characters for consistency tracking', 'describe key character features explicitly even with reference images'], communityInsights: ['ELO 1235 — competitive with GPT Image 1.5 (1264)', 'April 2026 quality decline reached fever pitch across Reddit and forums', 'Google silently replaced Pro with NB2 as default in Gemini App', 'Imagen 4 being deprecated June 2026 — all roads lead to Nano Banana'], costEfficiency: 'Expensive at 24 cr. 6x NB2 cost. Justified only for complex compositions where World Simulator reasoning is actually needed.', comparedTo: { 'nano-banana-2': 'NB2 is half price, faster, more ref images (14 vs 11). Reserve Pro for complex compositions.', 'gpt4o': 'Similar price tier. GPT wins prompt adherence; Pro wins conversational editing workflow.' }, lastResearched: '2026-04-19', sources: ['https://deepmind.google/models/gemini-image/pro/', 'https://help.apiyi.com/en/nano-banana-pro-quality-decline-april-2026-analysis-en.html'] },
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', 'auto'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio, ...opts };
      if (imageUrls?.length) input.image_input = imageUrls;
      return input;
    },
  },

  // Z-Image
  'z-image': {
    name: 'Z-Image',
    description: 'Lightweight general-purpose generation at lowest cost',
    capabilities: ['photorealistic', 'illustration'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    buildInput(prompt, aspectRatio) {
      return { prompt, aspect_ratio: aspectRatio };
    },
  },

  // Ideogram
  'ideogram/character': {
    name: 'Ideogram Character',
    description: 'Single-image character consistency. Extracts facial features from one ref photo. Simpler than LoRA but less precise. Free on ideogram.ai.',
    capabilities: ['character-design', 'illustration', 'text-rendering', 'game-art'],
    research: { verdict: 'Single-image character consistency system — extracts facial features, hairstyle, proportions from one reference and maintains across generations. Simpler and faster than LoRA training but less precise. Accessories (wings, clothing details) can drift. Three operations: base, edit (mask), remix (style transfer). Practical for mascots, storybooks, game characters, and branded content.', bestFor: ['consistent branded mascots across scenes', 'storybook and comic character illustration', 'game character concept art in multiple poses', 'character-driven social media series'], weaknesses: ['accessories drift between generations', 'clothing changes unpredictably', 'less precise than trained LoRA', 'best for faces/hair — body proportions less reliable'], promptTechniques: ['use clear, well-lit reference with face prominent', 'adjust character mask to control hair, clothing, accessories', 'specify which features matter most in prompt', 'use REALISTIC for photo consistency, FICTION for illustrated'], communityInsights: ['fast vs LoRA training — upload one image and go', 'works best for face/hair consistency; everything else approximate', 'masking control is standout feature for fine-tuning trait carryover'], costEfficiency: 'Free on ideogram.ai. Same 5 cr on kie.ai API. Extremely cost-effective vs LoRA training.', comparedTo: { 'sora/characters': 'Sora Characters is video — 95%+ consistency. Ideogram is image-only with better static quality and text.' }, lastResearched: '2026-04-19', sources: ['https://ideogram.ai/features/character', 'https://blog.fal.ai/introducing-ideogram-character/'] },
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'REALISTIC', 'FICTION'], default: 'AUTO' },
      expand_prompt: { type: 'boolean', default: true, description: 'MagicPrompt enhancement' },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, reference_image_urls: imageUrls, image_size: aspectRatio, ...opts };
    },
  },
  'ideogram/character-edit': {
    name: 'Ideogram Character Edit',
    description: 'Edit images while preserving character identity',
    capabilities: ['character-design', 'editing'],
    type: 'market',
    requiresImage: true,
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'REALISTIC', 'FICTION'], default: 'AUTO' },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
    },
    buildInput(prompt, _ar, imageUrls, opts) {
      // Expects image_url, mask_url, reference_image_urls passed via model_options
      return { prompt, reference_image_urls: imageUrls, ...opts };
    },
  },
  'ideogram/v3-reframe': {
    name: 'Ideogram v3 Reframe (outpaint)',
    description: 'Intelligent outpainting — extend images to any aspect ratio with generated context. Cross-platform content adaptation in one click.',
    capabilities: ['outpainting', 'editing', 'multi-platform'],
    research: { verdict: 'Intelligent outpainting — extends images to different aspect ratios with generated contextual content. Killer use case: take one square image, generate Instagram (1:1), TikTok (9:16), YouTube (16:9), Stories (4:3) versions without manual cropping. Not just stretching — generates new content in extended areas. Genuine time-saver for multi-platform content teams.', bestFor: ['adapting hero image for multiple social platforms', 'converting square to widescreen for YouTube', 'extending portrait to landscape for presentations', 'e-commerce products needing multiple format variants'], weaknesses: ['extended areas may not perfectly match original style', 'complex scenes produce odd compositions when extended', 'limited to preset aspect ratios'], costEfficiency: '5 cr — exceptional value. One generation replaces what would be a Photoshop session.', comparedTo: { 'photoshop-generative-fill': 'Photoshop more precise but requires subscription and manual workflow. Ideogram is API-first and instant.' }, lastResearched: '2026-04-19', sources: ['https://developer.ideogram.ai/api-reference/api-reference/reframe-v3'] },
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'GENERAL', 'REALISTIC', 'DESIGN'], default: 'AUTO' },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
    },
    buildInput(_prompt, aspectRatio, imageUrls, opts) {
      return { image_url: imageUrls?.[0], image_size: aspectRatio, ...opts };
    },
  },

  // Qwen
  // ── Qwen Image 3.0 (standard + Pro) ──
  'qwen3/text-to-image': {
    name: 'Qwen Image 3.0',
    description: 'NEW (Aug 2026) — Qwen 3.0 standard: 4.8 cr flat for 1K OR 2K, with seed/negative-prompt/prompt_extend controls the old qwen line lacked.',
    capabilities: ['illustration', 'anime', 'photorealistic', 'budget', 'latest', 'new'],
    research: { verdict: 'Qwen Image 3.0 reached kie August 2026 in two tiers: standard (4.8 cr flat, 1K or 2K — 2K at no premium is unusual) and Pro (6.4 cr @1K, 12 @2K). Successor to the qwen/qwen2 budget line that has anchored the cheap-anime/illustration slot since launch. Surface is the richest of the budget image models: resolution, image_size (aspect), prompt_extend (LLM prompt expansion — on by default), negative_prompt, seed, nsfw_checker toggle, and I2I variants with 0.5 cr per input image. All four slugs live-probed 2026-08-26 (note the Pro slugs live under qwen3/pro-*, not qwen3-pro/*); no kie-side generations or independent benchmarks yet — the Qwen2 track record (strong stylized/anime, budget king) is the prior.', bestFor: ['budget generation with modern controls (seed, negative prompt) the old qwen line lacked', '2K output at the 1K price (standard tier)', 'anime/stylized work where qwen2 was already the value pick', 'reproducible variants via seed'], weaknesses: ['days old on kie — no benchmarks', 'prompt_extend defaults ON: outputs may drift from literal prompts (disable for precise control)', 'nsfw_checker default may block borderline artistic content'], promptTechniques: ['disable prompt_extend for exact prompt adherence', 'use negative_prompt for the classic quality boilerplate', 'pin seed for iteration on a composition'], costEfficiency: 'Standard 4.8 cr flat incl. 2K; Pro 6.4/12. Slightly above old qwen (4) with far more control. PRICING_ESTIMATED pending empirical confirmation.', comparedTo: { 'qwen/text-to-image': 'Qwen 1.x/2 stay the absolute floor at 4 cr; 3.0 adds 2K, seed, negative prompts for +0.8 cr.', 'z-image': 'z-image (3 cr) remains the cheapest slot; qwen3 is the feature-rich budget pick.', 'seedream/5-lite-text-to-image': 'NB2-Lite-class rivals; qwen3 wins on stylized + controls, 5-Lite on photoreal speed.' }, lastResearched: '2026-08-26', sources: ['https://docs.kie.ai/market/qwen3/text-to-image', 'https://kie.ai/qwen-image-3'] },
    type: 'market',
    apiModel: 'qwen3/text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      prompt_extend: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean', default: true },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_size: aspectRatio, resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.prompt_extend !== undefined) input.prompt_extend = opts.prompt_extend;
      if (opts.negative_prompt) input.negative_prompt = opts.negative_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'qwen3/image-to-image': {
    name: 'Qwen Image 3.0 (img2img)',
    description: 'NEW (Aug 2026) — Qwen 3.0 image-to-image, 4.8 cr + 0.5 cr per input image.',
    capabilities: ['editing', 'style-transfer', 'budget', 'latest', 'new'],
    type: 'market',
    apiModel: 'qwen3/image-to-image',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      prompt_extend: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean', default: true },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_urls: imageUrls, image_size: aspectRatio, resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.prompt_extend !== undefined) input.prompt_extend = opts.prompt_extend;
      if (opts.negative_prompt) input.negative_prompt = opts.negative_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'qwen3/pro-text-to-image': {
    name: 'Qwen Image 3.0 Pro',
    description: 'NEW (Aug 2026) — Pro tier: 6.4 cr @1K, 12 @2K. Same control surface as standard.',
    capabilities: ['illustration', 'photorealistic', 'text-rendering', 'latest', 'new'],
    type: 'market',
    apiModel: 'qwen3/pro-text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      prompt_extend: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean', default: true },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_size: aspectRatio, resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.prompt_extend !== undefined) input.prompt_extend = opts.prompt_extend;
      if (opts.negative_prompt) input.negative_prompt = opts.negative_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'qwen3/pro-image-to-image': {
    name: 'Qwen Image 3.0 Pro (img2img)',
    description: 'NEW (Aug 2026) — Pro image-to-image: 6.4 cr @1K, 12 @2K + 0.5 cr per input.',
    capabilities: ['editing', 'style-transfer', 'latest', 'new'],
    type: 'market',
    apiModel: 'qwen3/pro-image-to-image',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      prompt_extend: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean', default: true },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_urls: imageUrls, image_size: aspectRatio, resolution: opts.resolution || '1K', output_format: opts.output_format || 'png' };
      if (opts.prompt_extend !== undefined) input.prompt_extend = opts.prompt_extend;
      if (opts.negative_prompt) input.negative_prompt = opts.negative_prompt;
      if (opts.seed !== undefined) input.seed = opts.seed;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'qwen/text-to-image': {
    name: 'Qwen Text-to-Image',
    description: 'Qwen generation with fine inference step control. Good for anime and illustration at low cost.',
    capabilities: ['illustration', 'photorealistic', 'anime', 'game-art'],
    type: 'market',
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      num_inference_steps: { type: 'number', min: 2, max: 250, default: 30 },
      guidance_scale: { type: 'number', min: 0, max: 20, default: 2.5 },
      negative_prompt: { type: 'string' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      seed: { type: 'number' },
      acceleration: { type: 'string', enum: ['none', 'regular', 'high'], default: 'none' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, ...opts };
    },
  },
  'qwen/image-to-image': {
    name: 'Qwen Image-to-Image',
    description: 'Qwen image-to-image with strength control',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    requiresImage: true,
    options: {
      strength: { type: 'number', min: 0, max: 1, default: 0.8 },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
      acceleration: { type: 'string', enum: ['none', 'regular', 'high'], default: 'none' },
    },
    buildInput(prompt, _ar, imageUrls, opts) {
      return { prompt, image_url: imageUrls?.[0], ...opts };
    },
  },
  'qwen/image-edit': {
    name: 'Qwen Image Edit',
    description: 'Qwen image editing with fine-grained controls',
    capabilities: ['editing'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      num_inference_steps: { type: 'number', min: 2, max: 49, default: 25 },
      guidance_scale: { type: 'number', min: 0, max: 20, default: 4 },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      negative_prompt: { type: 'string' },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'] },
      seed: { type: 'number' },
      acceleration: { type: 'string', enum: ['none', 'regular', 'high'], default: 'none' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_url: imageUrls?.[0], image_size: aspectRatio, ...opts };
    },
  },
  'qwen2/image-edit': {
    name: 'Qwen2 Image Edit',
    description: 'Qwen2 improved image editing',
    capabilities: ['editing'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
    options: {
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_url: imageUrls?.[0], image_size: aspectRatio, ...opts };
    },
  },

  // Recraft (utility)
  'recraft/crisp-upscale': {
    name: 'Recraft Upscale',
    description: 'AI image upscaling with detail enhancement',
    capabilities: ['upscale'],
    type: 'market',
    requiresImage: true,
    buildInput(_prompt, _ar, imageUrls) {
      return { image: imageUrls?.[0] };
    },
  },
  'recraft/remove-background': {
    name: 'Recraft Remove Background',
    description: 'Clean AI-powered background removal',
    capabilities: ['background-removal'],
    type: 'market',
    requiresImage: true,
    buildInput(_prompt, _ar, imageUrls) {
      return { image: imageUrls?.[0] };
    },
  },

  // Topaz (utility)
  'topaz/image-upscale': {
    name: 'Topaz Image Upscale',
    description: 'Topaz AI upscale up to 8x resolution',
    capabilities: ['upscale'],
    type: 'market',
    requiresImage: true,
    options: {
      upscale_factor: { type: 'string', enum: ['1', '2', '4', '8'], default: '2' },
    },
    buildInput(_prompt, _ar, imageUrls, opts) {
      return { image_url: imageUrls?.[0], upscale_factor: opts.upscale_factor || '2' };
    },
  },

  // ── Seedream 5.0 Lite (ByteDance) ──
  // ── Seedream 5.0 Pro — flagship T2I/I2I + layer decomposition (see seedream_layer_decompose tool) ──
  'seedream/5-pro-text-to-image': {
    name: 'Seedream 5.0 Pro',
    description: 'NEW (Aug 2026) — ByteDance flagship image tier above 5.0 Lite. 7 cr @1K/1.5K, 14 cr @2K. Sibling endpoints: image-to-image and the unique layer-decomposition (seedream_layer_decompose tool).',
    capabilities: ['photorealistic', 'illustration', 'design', 'text-rendering', 'latest', 'new'],
    research: { verdict: 'ByteDance\'s Seedream 5.0 Pro reached kie August 2026 as the Pro tier above 5.0 Lite: T2I, I2I, and a catalog-unique layer-decomposition endpoint that splits an image into independent layers (each output layer billed as one image — see the seedream_layer_decompose tool). Docs-scraped surface: prose prompts (the T2I sample is a full design brief), aspect_ratio, quality ("basic" in samples), output_format; I2I adds image_urls with per-input billing (0.5 cr each, first free). All three slugs live-probed 2026-08-26; no kie-side generations yet and no independent benchmarks — the 4.x family record (4.5 strong at design/game-art) is the prior. Pricing published: 7 cr @1K/1.5K, 14 @2K — between NB2 Lite (4) and NB Pro (24).', bestFor: ['design-brief-style prompts (posters, product sheets, UI concepts) where 4.5 was already strong', 'layered deliverables via layer decomposition — text/subject/background as separate images', 'Pro-tier quality at 7 cr before committing to 24-cr NB Pro'], weaknesses: ['no independent benchmarks yet — 5.0 Pro is days old on kie', 'quality enum undocumented beyond "basic" sample', 'input images billed (0.5 cr, first free) on I2I'], promptTechniques: ['write full design briefs — the docs sample is a paragraph-long SaaS promo spec', 'for layers: bound targets with <bbox>x1 y1 x2 y2</bbox> tags in the decomposition prompt'], costEfficiency: '7 cr @1K / 14 @2K published (~20% below official per kie), PRICING_ESTIMATED until empirically confirmed. Layer decomposition bills per OUTPUT layer incl. base.', comparedTo: { 'seedream/5-lite-text-to-image': 'Lite is the volume tier; Pro adds quality headroom + the layer/I2I surface.', 'nano-banana-pro': 'NB Pro (24 cr) keeps the reasoning/grounding crown; 5.0 Pro at 7 cr is the value play for design output.' }, lastResearched: '2026-08-26', sources: ['https://docs.kie.ai/market/seedream/5-pro-text-to-image', 'https://docs.kie.ai/market/seedream/5-pro-layer-decomposition', 'https://kie.ai/seedream-5-0-pro'] },
    type: 'market',
    apiModel: 'seedream/5-pro-text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
    options: {
      quality: { type: 'string', default: 'basic', description: 'Docs sample value: "basic"' },
      size: { type: 'string', default: 'auto', description: '1K/1.5K = 7 cr, 2K = 14 cr' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, quality: opts.quality || 'basic', size: opts.size || 'auto', output_format: opts.output_format || 'png' };
    },
  },
  'seedream/5-pro-image-to-image': {
    name: 'Seedream 5.0 Pro (img2img)',
    description: 'NEW (Aug 2026) — Pro-tier image editing/restyling. 7 cr @1K, 14 @2K + 0.5 cr per input image (first free).',
    capabilities: ['editing', 'style-transfer', 'latest', 'new'],
    type: 'market',
    apiModel: 'seedream/5-pro-image-to-image',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
    options: {
      quality: { type: 'string', default: 'basic' },
      size: { type: 'string', default: 'auto', description: '1K = 7 cr, 2K = 14 cr; inputs 0.5 cr each, first free' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_urls: imageUrls, aspect_ratio: aspectRatio, quality: opts.quality || 'basic', size: opts.size || 'auto', output_format: opts.output_format || 'png' };
    },
  },
  // ── Seedream 5.5 (Nov 2026) — 3.6 cr @1K/1.5K, 6.3 @2K; transparent backgrounds; layer split via seedream_layer_decompose tier="5.5" ──
  'seedream/5-5-text-to-image': {
    name: 'Seedream 5.5',
    description: 'NEW (Nov 2026) — ByteDance Seedream 5.5: photorealistic generation at about half the price of 5.0 Pro. 3.6 cr at 1K / 1.5K, 6.3 cr at 2K (the default). 8 aspect ratios incl. 21:9, transparent background (PNG). Layer decomposition via seedream_layer_decompose tier="5.5".',
    capabilities: ['photorealistic', 'illustration', 'design', 'text-rendering', 'transparent-background', 'latest', 'new'],
    type: 'market',
    apiModel: 'seedream/5-5-text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    maxPromptChars: 5000,
    options: {
      size: { type: 'string', enum: ['1K', '1.5K', '2K'], default: '2K', description: '1K / 1.5K = 3.6 cr, 2K = 6.3 cr' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      background: { type: 'string', enum: ['auto', 'transparent', 'opaque'], default: 'auto', description: 'transparent needs output_format png' },
      nsfw_checker: { type: 'boolean' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      if (opts.background === 'transparent' && opts.output_format === 'jpeg') throw new Error('seedream/5-5: background="transparent" needs output_format="png"');
      const input = { prompt, aspect_ratio: aspectRatio || '1:1', size: opts.size || '2K', output_format: opts.output_format || 'png' };
      if (opts.background) input.background = opts.background;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'seedream/5-5-image-to-image': {
    name: 'Seedream 5.5 (img2img)',
    description: 'NEW (Nov 2026) — Seedream 5.5 editing / restyling with 1-10 input images (JPEG/PNG/WebP, ≤10 MB each). 3.6 cr at 1K / 1.5K, 6.3 cr at 2K (default) PLUS 1.44 cr per input image — a 2K edit of one image is 7.74 cr. aspect_ratio "auto" keeps the model\'s choice; transparent background (PNG).',
    capabilities: ['editing', 'style-transfer', 'multi-reference', 'transparent-background', 'latest', 'new'],
    type: 'market',
    apiModel: 'seedream/5-5-image-to-image',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    maxPromptChars: 5000,
    options: {
      size: { type: 'string', enum: ['1K', '1.5K', '2K'], default: '2K', description: '1K / 1.5K = 3.6 cr, 2K = 6.3 cr; + 1.44 cr per input image' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      background: { type: 'string', enum: ['auto', 'transparent', 'opaque'], default: 'auto', description: 'transparent needs output_format png' },
      nsfw_checker: { type: 'boolean' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      if (opts.background === 'transparent' && opts.output_format === 'jpeg') throw new Error('seedream/5-5: background="transparent" needs output_format="png"');
      const input = { prompt, image_urls: (imageUrls || []).slice(0, 10), aspect_ratio: aspectRatio || 'auto', size: opts.size || '2K', output_format: opts.output_format || 'png' };
      if (opts.background) input.background = opts.background;
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  // ── MiniMax H3 Image (Nov 2026) — 1.8 cr up to 4.5 MP (1K/2K), 5.5 cr up to 20 MP (4K); exact custom sizes ──
  'minimax-h3/text-to-image': {
    name: 'MiniMax H3 Image',
    description: 'NEW (Nov 2026) — MiniMax-H3-Image: 1.8 cr per image at 1K OR 2K (default 2K), 5.5 cr at 4K — one of the cheapest 2K/4K generators. 11 aspect ratios incl. 5:4 and 21:9, or an exact custom size (model_options.width + height, 655,360-20,000,000 px, between 1:3 and 3:1). Prompt expansion is on by default (recommended); aspect_ratio "auto" lets the rewriter pick the shape.',
    capabilities: ['photorealistic', 'illustration', 'budget', '4k', 'custom-size', 'latest', 'new'],
    type: 'market',
    apiModel: 'minimax-h3/text-to-image',
    aspectRatios: ['auto', '1:1', '5:4', '4:3', '3:2', '16:9', '21:9', '4:5', '3:4', '2:3', '9:16'],
    maxPromptChars: 5000,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '2K', description: '1K / 2K = 1.8 cr, 4K = 5.5 cr' },
      width: { type: 'number', min: 1, max: 8192, description: 'Exact output width in px — set with height; replaces resolution + aspect_ratio' },
      height: { type: 'number', min: 1, max: 8192, description: 'Exact output height in px — set with width' },
      expand_prompt: { type: 'boolean', default: true, description: 'Prompt rewriter (recommended on). With false, aspect_ratio "auto" becomes 1:1' },
      seed: { type: 'number', min: 0, max: 2147483647 },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return minimaxH3ImageInput('minimax-h3/text-to-image', prompt, aspectRatio, null, opts);
    },
  },
  'minimax-h3/image-edit': {
    name: 'MiniMax H3 Image (edit)',
    description: 'NEW (Nov 2026) — MiniMax-H3-Image editing with up to 16 reference images. 1.8 cr at 1K / 2K (default 2K), 5.5 cr at 4K, PLUS 0.5 cr per reference image (including the first). Same aspect ratios and exact custom sizes (model_options.width + height) as minimax-h3/text-to-image.',
    capabilities: ['editing', 'multi-reference', 'budget', '4k', 'custom-size', 'latest', 'new'],
    type: 'market',
    apiModel: 'minimax-h3/image-edit',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '5:4', '4:3', '3:2', '16:9', '21:9', '4:5', '3:4', '2:3', '9:16'],
    maxPromptChars: 5000,
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '2K', description: '1K / 2K = 1.8 cr, 4K = 5.5 cr; + 0.5 cr per reference image' },
      width: { type: 'number', min: 1, max: 8192, description: 'Exact output width in px — set with height; replaces resolution + aspect_ratio' },
      height: { type: 'number', min: 1, max: 8192, description: 'Exact output height in px — set with width' },
      expand_prompt: { type: 'boolean', default: true },
      seed: { type: 'number', min: 0, max: 2147483647 },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return minimaxH3ImageInput('minimax-h3/image-edit', prompt, aspectRatio, (imageUrls || []).slice(0, 16), opts);
    },
  },
  // ── Kling 4.0 Image (Nov 2026, #144) — 2K 11.3 / 4K 17 / 8K 28.3 cr per output image, + 0.5 per reference image or element ──
  'kling-4-0/image': {
    name: 'Kling Image 4.0',
    description: 'NEW (Nov 2026) — Kling Image 4.0: native 2K / 4K / 8K text-to-image AND image-to-image in one model. Omit image_urls for T2I; pass up to 10 references and mention them in the prompt as @image_1, @image_2… Named subjects via model_options.elements ([{name, image_urls: 2-4 views}], mention as @Name). mode "series" makes a coherent set of 2-10 images (e.g. one character morning to night). 11.3 / 17 / 28.3 cr per output image at 2k (default) / 4k / 8k, PLUS 0.5 cr per reference image or element. 8k returns JPEG.',
    capabilities: ['photorealistic', 'illustration', 'editing', 'multi-reference', 'character', 'series', '4k', '8k', 'latest', 'new'],
    type: 'market',
    apiModel: 'kling-4-0/image',
    aspectRatios: ['auto', '9:16', '2:3', '3:4', '1:1', '4:3', '3:2', '16:9', '21:9'],
    maxPromptChars: 20000,
    options: {
      resolution: { type: 'string', enum: ['2k', '4k', '8k'], default: '2k', description: '11.3 / 17 / 28.3 cr per output image' },
      mode: { type: 'string', enum: ['default', 'series'], default: 'default', description: 'series = a coherent set (needs count 2-10)' },
      count: { type: 'number', min: 1, max: 10, default: 1, description: 'Images to generate: 1-9 (default mode) or 2-10 (series) — each is billed' },
      elements: { type: 'array', description: 'Named subjects [{name, image_urls: [2-4 views, primary first], tag?, description?}]; mention as @name. image_urls + elements ≤ 10; each adds 0.5 cr' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return kling4ImageInput(prompt, aspectRatio, imageUrls, opts);
    },
  },
  'kling-4-0/long-image': {
    name: 'Kling Image 4.0 Long Image',
    description: 'NEW (Nov 2026) — Kling Image 4.0 long-image designer: ONE tall image per task. skill "ecommerce" (default) builds a product detail page from 1-3 product photos in image_urls (@image_1…); length short (2-5 sections) / medium / long (11-18). skill "webpage" designs a web page from model_options.style_image (@style) and/or subject_image (@subject). Per long image at 1k / 2k (default): ecommerce short 42.5 / 51, medium 84.5 / 99, long 141 / 155; webpage 99 / 107.5 — plus 0.5 cr per input image.',
    capabilities: ['design', 'ecommerce', 'product', 'web-design', 'layout', 'latest', 'new'],
    type: 'market',
    apiModel: 'kling-4-0/long-image',
    aspectRatios: [],
    maxPromptChars: 20000,
    options: {
      skill: { type: 'string', enum: ['ecommerce', 'webpage'], default: 'ecommerce' },
      length: { type: 'string', enum: ['short', 'medium', 'long'], default: 'medium', description: 'ecommerce only: about 2-5 / 6-10 / 11-18 sections' },
      resolution: { type: 'string', enum: ['1k', '2k'], default: '2k' },
      style_image: { type: 'string', description: 'webpage only: style/layout reference URL, mention as @style' },
      subject_image: { type: 'string', description: 'webpage only: subject to keep, mention as @subject' },
    },
    buildInput(prompt, _ar, imageUrls, opts) {
      return kling4LongImageInput(prompt, imageUrls, opts);
    },
  },
  // ── Seedream 5.0 Flash (Oct 2026) — cheapest 5.0 tier: 3.24 cr flat at 1K/1.5K/2K ──
  'seedream/5-flash-text-to-image': {
    name: 'Seedream 5.0 Flash',
    description: 'NEW (Oct 2026) — fast, cheap Seedream 5.0 tier: 3.24 cr flat at 1K, 1.5K OR 2K (Pro is 7/14). 8 aspect ratios incl. 21:9. Layer decomposition via seedream_layer_decompose tier="flash".',
    capabilities: ['photorealistic', 'illustration', 'design', 'budget', 'latest', 'new'],
    type: 'market',
    apiModel: 'seedream/5-flash-text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    maxPromptChars: 5000,
    options: {
      size: { type: 'string', enum: ['1K', '1.5K', '2K'], default: '1K', description: 'Same price at every size — 2K costs no more' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      nsfw_checker: { type: 'boolean' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || '1:1', size: opts.size || '1K', output_format: opts.output_format || 'png' };
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'seedream/5-flash-image-to-image': {
    name: 'Seedream 5.0 Flash (img2img)',
    description: 'NEW (Oct 2026) — Seedream 5.0 Flash editing/restyling with up to 10 reference images. 3.24 cr flat at 1K/1.5K/2K.',
    capabilities: ['editing', 'style-transfer', 'multi-reference', 'budget', 'latest', 'new'],
    type: 'market',
    apiModel: 'seedream/5-flash-image-to-image',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    maxPromptChars: 5000,
    options: {
      size: { type: 'string', enum: ['1K', '1.5K', '2K'], default: '1K' },
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      nsfw_checker: { type: 'boolean' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, image_urls: (imageUrls || []).slice(0, 10), aspect_ratio: aspectRatio || '1:1', size: opts.size || '1K', output_format: opts.output_format || 'png' };
      if (opts.nsfw_checker !== undefined) input.nsfw_checker = opts.nsfw_checker;
      return input;
    },
  },
  'seedream/5-lite-text-to-image': {
    name: 'Seedream 5.0 Lite',
    description: 'Seedream 5.0 Lite with 2K/4K quality tiers. Great for 3D renders and game art.',
    capabilities: ['photorealistic', 'illustration', 'text-rendering', '3d-render', 'game-art', 'concept-art'],
    type: 'market',
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    options: {
      quality: { type: 'string', enum: ['basic', 'high'], default: 'basic', description: 'basic=2K, high=4K' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, aspect_ratio: aspectRatio, quality: opts.quality || 'basic' };
    },
  },
  'seedream/5-lite-image-to-image': {
    name: 'Seedream 5.0 Lite (img2img)',
    description: 'Seedream 5.0 Lite image-to-image editing',
    capabilities: ['editing', 'style-transfer'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '21:9'],
    options: {
      quality: { type: 'string', enum: ['basic', 'high'], default: 'basic' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_urls: imageUrls, aspect_ratio: aspectRatio, quality: opts.quality || 'basic' };
    },
  },

  // ── Muse Image 2.0 (Dec 2026, #173) — Meta; one endpoint for T2I / edit / combine, 1 cr per image at 1K or 2K ──
  'muse/image-2-0': {
    name: 'Muse Image 2.0 (Meta)',
    description: 'NEW (Dec 2026) — Meta Muse Image 2.0: text-to-image, or edit / combine up to 10 input images (image_urls, called @Image1…@Image10 in the prompt — say what each is for). Clean lettering and consistent people/products. One image per request, 1 cr at 1K or 2K. Size: aspect_ratio (13 ratios incl. 4:1 / 1:4; "auto" lets the model pick, and resolution then has no effect; with input images the tool\'s 2:3 default becomes auto, keeping the source shape) + resolution 1K / 2K, or model_options.image_size "WxH" (exact pixels, overrides both). Output webp by default.',
    capabilities: ['text-rendering', 'editing', 'multi-reference', 'composition', 'photorealistic', 'custom-size', 'cheap', 'latest', 'new'],
    type: 'market',
    apiModel: 'muse/image-2-0',
    maxPromptChars: 32000,
    aspectRatios: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K', description: 'Same price (1 cr). Only applies with a specific aspect_ratio (ignored with auto)' },
      image_size: { type: 'string', description: 'Exact output size "WxH", e.g. "1280x720" — overrides aspect_ratio + resolution. 262,144-4,608,000 px total, ratio 1:4-4:1' },
      output_format: { type: 'string', enum: ['webp', 'png', 'jpeg'], default: 'webp' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const id = 'muse/image-2-0';
      const input = { prompt };
      if (imageUrls?.length) {
        if (imageUrls.length > 10) throw new Error(`${id}: at most 10 input images (got ${imageUrls.length})`);
        input.images = imageUrls;
      }
      if (opts.image_size) {
        const m = /^(\d+)x(\d+)$/.exec(String(opts.image_size));
        if (!m) throw new Error(`${id}: image_size must be "WxH", e.g. "1280x720"`);
        const [w, h] = [Number(m[1]), Number(m[2])];
        const px = Math.ceil(w / 16) * 16 * Math.ceil(h / 16) * 16;
        if (px < 262144 || px > 4608000) throw new Error(`${id}: image_size must be 262,144-4,608,000 px in total (got ${w}x${h})`);
        if (Math.max(w, h) > 4 * Math.min(w, h)) throw new Error(`${id}: image_size aspect ratio must be between 1:4 and 4:1`);
        input.image_size = `${w}x${h}`;
      } else {
        // With input images, generate_image's 2:3 default would reshape the edit: send "auto" (keeps the
        // reference's shape) unless another ratio was asked for. An exact 2:3 edit can use image_size.
        input.aspect_ratio = !aspectRatio || (imageUrls?.length && aspectRatio === '2:3') ? 'auto' : aspectRatio;
        if (opts.resolution) input.resolution = opts.resolution;
      }
      if (opts.output_format) input.output_format = opts.output_format;
      return input;
    },
  },

  // ── Ideogram 4.6 Dev (Dec 2026, #164) — 5 cr per image ≤ 2048×2048 px, 10 cr above (custom sizes only) ──
  'ideogram/v4-6-dev-text-to-image': {
    name: 'Ideogram 4.6 Dev',
    description: 'NEW (Dec 2026) — Ideogram 4.6 Dev text-to-image, Ideogram\'s text-in-image strength. Size: aspect_ratio as a ratio (1:1, 2:3 — the tool default —, 3:2, 3:4, 4:3, 9:16, 16:9, 21:9 → the largest exact size within 2048×2048 px) or an Ideogram preset (auto = 2048×2048, square_hd 1024², square 512², portrait_4_3, portrait_16_9, landscape_4_3, landscape_16_9), or an exact model_options.width + height (256-4096 px, multiples of 32, ≤ 6:1). 5 cr per image up to 2048×2048 px total; 10 cr for larger (4K — custom sizes only). Prompt expansion is on by default (set enable_prompt_expansion false for detailed prompts: much faster).',
    capabilities: ['text-rendering', 'typography', 'design', 'logo', 'illustration', '4k', 'custom-size', 'latest', 'new'],
    type: 'market',
    apiModel: 'ideogram/v4-6-dev-text-to-image',
    maxPromptChars: 5000,
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9', 'auto', 'square_hd', 'square', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      width: { type: 'number', min: 256, max: 4096, description: 'Exact output width (multiple of 32) — set with height; replaces aspect_ratio. Above 2048×2048 px total = 4K tier (10 cr)' },
      height: { type: 'number', min: 256, max: 4096, description: 'Exact output height (multiple of 32) — set with width' },
      enable_prompt_expansion: { type: 'boolean', default: true, description: 'Rewrite the prompt into a more detailed one first (kie default on)' },
      seed: { type: 'number', min: 0, max: 2147483647 },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return ideogram46Input('ideogram/v4-6-dev-text-to-image', prompt, aspectRatio, null, opts);
    },
  },
  'ideogram/v4-6-dev-edit': {
    name: 'Ideogram 4.6 Dev Edit',
    description: 'NEW (Dec 2026) — Ideogram 4.6 Dev instruction editing: image_urls[0] is the image to edit (JPG/PNG/WEBP ≤ 30 MB), image_urls[1..4] (or model_options.reference_image_urls) are up to 4 references to combine in. The output keeps the source size by default (Ideogram "auto": untouched parts stay as they are); aspect_ratio takes only an Ideogram preset name (square_hd, square, portrait_4_3, portrait_16_9, landscape_4_3, landscape_16_9 — plain ratios like 2:3 are ignored), or set an exact model_options.width + height. 5 cr per image up to 2048×2048 px of OUTPUT, 10 cr above — with "auto" that is the source image\'s size.',
    capabilities: ['editing', 'text-rendering', 'multi-reference', 'custom-size', 'latest', 'new'],
    type: 'market',
    apiModel: 'ideogram/v4-6-dev-edit',
    requiresImage: true,
    maxPromptChars: 5000,
    aspectRatios: [],   // presets are read in buildInput; plain ratios (incl. the tool's 2:3 default) fall back to "auto"
    options: {
      reference_image_urls: { type: 'array', description: 'Up to 4 reference images (default: image_urls[1..4])' },
      width: { type: 'number', min: 256, max: 4096, description: 'Exact output width (multiple of 32) — set with height. Above 2048×2048 px total = 10 cr' },
      height: { type: 'number', min: 256, max: 4096, description: 'Exact output height (multiple of 32) — set with width' },
      seed: { type: 'number', min: 0, max: 2147483647 },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const refs = opts.reference_image_urls ?? (imageUrls || []).slice(1);
      return ideogram46Input('ideogram/v4-6-dev-edit', prompt, aspectRatio, imageUrls?.[0], { ...opts, reference_image_urls: refs });
    },
  },

  // ── Ideogram v3 ──
  'ideogram/v3-text-to-image': {
    name: 'Ideogram v3',
    description: 'Text-in-image specialist. 90% text accuracy, Style Code system (4.3B presets), 3 speed tiers. Not for photorealistic people.',
    capabilities: ['illustration', 'text-rendering', 'photorealistic', 'concept-art', 'design', 'logo', 'typography'],
    research: { verdict: 'The original king of text-in-images, still elite for typography but no longer uncontested — GPT Image 1.5 and Seedream 4.5 have caught up. Remains specialist choice for logos, posters, marketing banners. Style Code system (4.3B presets), three rendering tiers (TURBO/BALANCED/QUALITY), Magic Prompt. Photorealism and human faces are genuine weaknesses. At 5 cr, cost-efficient for its niche.', bestFor: ['logos and brand identity with readable text', 'marketing posters and banners with typography', 'product label mockups and packaging', 'T-shirt slogans and print-on-demand', 'any image where text accuracy is primary requirement'], weaknesses: ['human faces render with unnatural textures — portraits are weakest area', 'photorealism trails Flux and Midjourney', 'complex multi-text compositions drop below 90% accuracy', 'non-Latin scripts only ~3.79/5', 'VibeDex 2026 ranks it #11/18 overall — competition has narrowed'], promptTechniques: ['put ALL text in quotation marks', 'add "all caps" or "title case" to reduce typos', 'keep text to 5-7 words for near-perfect accuracy', 'set Style to Design for cleaner compositions', 'use TURBO for drafts, BALANCED for production, QUALITY for finals', 'describe font properties not font names: "bold sans-serif" not "Helvetica"'], communityInsights: ['designers use as rapid concept tool before Illustrator — cuts iteration time dramatically', 'simple text (NYC, BEACH) renders perfectly; complex compositions less reliable', 'Style Code system with 4.3B presets is hidden power feature for brand consistency', 'consensus: best for text, mediocre for people, good enough for commercial design'], costEfficiency: '5 cr — excellent for text-heavy design. TURBO /bin/zsh.03, BALANCED /bin/zsh.06, QUALITY /bin/zsh.09 direct. Three tiers are cost optimization feature.', comparedTo: { 'gpt4o': 'GPT now matches text accuracy. GPT wins complex compositions; Ideogram wins design-oriented layouts and logo work.', 'nano-banana-2': 'NB2 has 94% text accuracy at 8 cr (nano-banana-2-1: 4 cr). Ideogram has Style Codes and design-focused workflow. Close competitors.' }, lastResearched: '2026-04-19', sources: ['https://ideogram.ai/features/3.0', 'https://vibedex.ai/blog/ideogram-3-review', 'https://pxz.ai/blog/ideogram-ai-review-2026'] },
    type: 'market',
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'GENERAL', 'REALISTIC', 'DESIGN'], default: 'AUTO' },
      expand_prompt: { type: 'boolean', default: true, description: 'MagicPrompt enhancement' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, ...opts };
    },
  },
  'ideogram/v3-edit': {
    name: 'Ideogram v3 Edit',
    description: 'Ideogram v3 inpainting and mask-based editing',
    capabilities: ['editing', 'text-rendering'],
    type: 'market',
    requiresImage: true,
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      expand_prompt: { type: 'boolean', default: true },
      mask_url: { type: 'string', description: 'Mask image URL for inpainting' },
      seed: { type: 'number' },
    },
    buildInput(prompt, _ar, imageUrls, opts) {
      const { mask_url, ...rest } = opts;
      return { prompt, image_url: imageUrls?.[0], mask_url, ...rest };
    },
  },
  'ideogram/v3-remix': {
    name: 'Ideogram v3 Remix',
    description: 'Remix existing images with style and strength control',
    capabilities: ['style-transfer', 'editing'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'GENERAL', 'REALISTIC', 'DESIGN'], default: 'AUTO' },
      expand_prompt: { type: 'boolean', default: true },
      strength: { type: 'number', min: 0.01, max: 1.0, default: 0.5 },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_url: imageUrls?.[0], image_size: aspectRatio, ...opts };
    },
  },
  'ideogram/character-remix': {
    name: 'Ideogram Character Remix',
    description: 'Remix with character reference preservation',
    capabilities: ['character-design', 'style-transfer'],
    type: 'market',
    requiresImage: true,
    aspectRatios: ['square', 'square_hd', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
    options: {
      rendering_speed: { type: 'string', enum: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      style: { type: 'string', enum: ['AUTO', 'REALISTIC', 'FICTION'], default: 'AUTO' },
      expand_prompt: { type: 'boolean', default: true },
      strength: { type: 'number', min: 0.01, max: 1.0, default: 0.5 },
      num_images: { type: 'string', enum: ['1', '2', '3', '4'], default: '1' },
      negative_prompt: { type: 'string' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      return { prompt, image_url: imageUrls?.[0], reference_image_urls: imageUrls?.slice(1), image_size: aspectRatio, ...opts };
    },
  },

  // ── Wan 2.7 Image ──
  'wan/2-7-image': {
    name: 'Wan 2.7 Image',
    description: 'Wan 2.7 with thinking mode and up to 4K output',
    capabilities: ['photorealistic', 'illustration', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '16:9', '4:3', '21:9', '3:4', '9:16', '8:1', '1:8'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' },
      n: { type: 'number', min: 1, max: 4, default: 1, description: 'Number of images to generate' },
      thinking_mode: { type: 'boolean', default: false },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio, ...opts };
      if (imageUrls?.length) input.input_urls = imageUrls;
      return input;
    },
  },
  'wan/2-7-image-pro': {
    name: 'Wan 2.7 Image Pro',
    description: 'Wan 2.7 Pro with higher quality reasoning-backed output',
    capabilities: ['photorealistic', 'illustration', 'reasoning'],
    type: 'market',
    aspectRatios: ['1:1', '16:9', '4:3', '21:9', '3:4', '9:16', '8:1', '1:8'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' },
      n: { type: 'number', min: 1, max: 4, default: 1 },
      thinking_mode: { type: 'boolean', default: false },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio, ...opts };
      if (imageUrls?.length) input.input_urls = imageUrls;
      return input;
    },
  },

  // ── Qwen2 Text-to-Image ──
  'qwen2/text-to-image': {
    name: 'Qwen2 Text-to-Image',
    description: 'Qwen2 text-to-image generation',
    capabilities: ['illustration', 'photorealistic'],
    type: 'market',
    aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
    options: {
      output_format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
      seed: { type: 'number' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      return { prompt, image_size: aspectRatio, ...opts };
    },
  },
  // Qwen Image 2.1 (Sept 2026)
  'qwen2-1/text-to-image': {
    name: 'Qwen Image 2.1',
    description: 'NEW (Sept 2026) — Qwen Image 2.1. 1K/2K, transparent background, prompt enhancement. 4 cr @1K, 8 @2K.',
    capabilities: ['illustration', 'anime', 'photorealistic', 'text-rendering', 'transparent-background', 'budget', 'latest', 'new'],
    type: 'market',
    apiModel: 'qwen2-1/text-to-image',
    aspectRatios: ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9', '9:21'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K', description: '1K 4 cr, 2K 8 cr' },
      background: { type: 'string', enum: ['opaque', 'transparent'], default: 'opaque', description: 'transparent needs png/webp output; describe only the subject' },
      output_format: { type: 'string', enum: ['png', 'webp', 'jpeg'], default: 'png' },
      enhance_prompt: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean' },
    },
    buildInput(prompt, aspectRatio, _imgs, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || '1:1', resolution: opts.resolution || '1K' };
      for (const k of ['background', 'output_format', 'enhance_prompt', 'seed', 'nsfw_checker']) {
        if (opts[k] !== undefined) input[k] = opts[k];
      }
      return input;
    },
  },
  'qwen2-1/image-to-image': {
    name: 'Qwen Image 2.1 (img2img)',
    description: 'NEW (Sept 2026) — Qwen Image 2.1: 1-10 reference images with multi-image compositing and mask inpainting. 1K/2K, transparent background, prompt enhancement. 4 cr @1K, 8 @2K.',
    capabilities: ['editing', 'multi-reference', 'inpainting', 'transparent-background', 'budget', 'latest', 'new'],
    type: 'market',
    apiModel: 'qwen2-1/image-to-image',
    requiresImage: true,
    aspectRatios: ['auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9', '9:21'],
    options: {
      resolution: { type: 'string', enum: ['1K', '2K'], default: '1K', description: '1K 4 cr, 2K 8 cr' },
      background: { type: 'string', enum: ['opaque', 'transparent'], default: 'opaque', description: 'transparent needs png/webp output; describe only the subject' },
      output_format: { type: 'string', enum: ['png', 'webp', 'jpeg'], default: 'png' },
      enhance_prompt: { type: 'boolean', default: true, description: 'Let Qwen expand the prompt' },
      seed: { type: 'number' },
      nsfw_checker: { type: 'boolean' },
      mask_url: { type: 'string', description: 'Inpaint mask (white = change, black = keep). Needs exactly ONE reference image; ignores aspect_ratio; not compatible with transparent background' },
    },
    buildInput(prompt, aspectRatio, imageUrls, opts) {
      const input = { prompt, aspect_ratio: aspectRatio || 'auto', resolution: opts.resolution || '1K' };
      input.image_urls = (imageUrls || []).slice(0, 10);
      for (const k of ['background', 'output_format', 'enhance_prompt', 'seed', 'nsfw_checker', 'mask_url']) {
        if (opts[k] !== undefined) input[k] = opts[k];
      }
      return input;
    },
  },
};

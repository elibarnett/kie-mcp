// Extracted from server.mjs for reviewability (issue #46). Pure data — no
// server-scope references. Imported (and re-exported) by server.mjs.


export const PRICING = {
  // ── Image Models (credits per image) ──
  'gpt4o': 6,
  'flux-kontext-pro': 50,
  'flux-kontext-max': 100,
  'gpt-image/1.5-text-to-image': 6,
  'gpt-image/1.5-image-to-image': 6,
  'gpt-image/2-text-to-image': 8,     // latest flagship, premium pricing
  'gpt-image/2-image-to-image': 8,
  // GPT Image 2.6 (Nov 2026) — Flare/Sunburst token-billed (5,400 cr / 1M output tokens); live 2:3 charges
  // 2026-11-05: 1K 6.14, 2K 8.23, 4K 17.53; a 1K edit with one ref 10.06. Economy: 5 cr flat (1K only).
  'gpt-image-2-6/flare-text-to-image': 6.2,
  'gpt-image-2-6/flare-image-to-image': 10.1,
  'gpt-image-2-6/sunburst-text-to-image': 6.2,
  'gpt-image-2-6/sunburst-image-to-image': 10.1,
  'gpt-image-2-6/economy-text-to-image': 5,
  'gpt-image-2-6/economy-image-to-image': 5,
  'gpt-image-2-5/flare-text-to-image': 6,        // GPT Image 2.5 (Sept 2026) — kie published 6/10/16 cr @1K/2K/4K; 1K empirically 6.0 on all 4 endpoints (2026-09-22)
  'gpt-image-2-5/flare-image-to-image': 6,
  'gpt-image-2-5/sunburst-text-to-image': 6,
  'gpt-image-2-5/sunburst-image-to-image': 6,
  'grok-imagine/text-to-image': 4,
  'grok-imagine/image-to-image': 4,
  'grok-imagine-image-2-0/text-to-image': 4,   // empirical 2026-08-14: exactly 4.0 cr
  'grok-imagine-image-2-0/segment-map': 0,     // empirical 2026-08-14: FREE (0.0 cr) — returns named regions + mask PNGs
  'grok-imagine-image-2-0/image-edit': 4,      // whole-image edit; empirical 2026-09-28: exactly 4.0 cr
  'grok-imagine-image-2-0/segment-edit': 4,    // region edit (split out of image-edit Sept 2026); empirical 2026-09-28: exactly 4.0 cr
  'flux-2/pro-text-to-image': 5,
  'flux-2/pro-image-to-image': 5,
  'flux-2/flex-text-to-image': 4,
  'flux-2/flex-image-to-image': 4,
  'flux-3/klein-text-to-image': 1.6,  // FLUX 3 Klein (Oct 2026): 1.6 / 2.5 / 6.5 cr per image at 1K / 2K / 4K (docs + kie.ai/flux-3; live 1K 1.6, 2026-10-19)
  'flux-3/klein-edit-image': 1.6,    // same tiers; up to 10 refs free (live 1K 1.6, 2026-10-19)
  'bytedance/seedream': 3.5,
  'bytedance/seedream-v4-text-to-image': 5,   // empirical 2026-09-24: a square T2I charged exactly 5.0 (table said 3.5)
  'bytedance/seedream-v4-edit': 3.5,
  'seedream/4.5-text-to-image': 5,
  'seedream/4.5-edit': 5,
  'google/imagen4': 8,        // kie raised 5→8 (drift watch 2026-09-22)
  'google/imagen4-fast': 4,   // kie raised 3→4 (drift watch 2026-09-22; empirically 4.0)
  'google/imagen4-ultra': 12, // kie raised 10→12 (drift watch 2026-09-22)
  'google/nano-banana': 4,
  'google/nano-banana-edit': 4,
  'nano-banana-2': 8,                  // kie doubled it Oct 2026: 8 / 12 / 18 cr at 1K / 2K / 4K (live 1K charge 8.0, 2026-10-07; was 4)
  'nano-banana-2-1': 4,                // Nano Banana 2.1 (Oct 2026): 4 / 6 / 9 cr at 1K / 2K / 4K (live 1K 4.0, 2K 6.0)
  'nano-banana-3-layer-decomposition': 4, // seedream_layer_decompose tier "nb3" — per OUTPUT layer incl. background: 4 / 6 / 9 / 18 cr at 1K / 2K / 4K / 8K — published, not live-verified 2026-12-15
  'nano-banana-3-segment': 4,          // nano_banana_segment — per OUTPUT image (one per object): 4 / 6 / 9 / 18 cr at 1K / 2K / 4K / 8K — published, not live-verified 2026-12-15
  'nano-banana-3-upscale': 6,          // Nano Banana 3 Upscale (Dec 2026, upscale_image model=nano-banana-3): 6 / 9 / 18 cr at 2K / 4K / 8K — published price, not live-verified 2026-12-15
  'nano-banana-3': 4,                  // Nano Banana 3 (Dec 2026): 4 / 6 / 9 / 18 cr at 1K / 2K / 4K / 8K — published price, not live-verified 2026-12-14
  'nano-banana-2-lite': 4,             // empirical 2026-07-02: one 1K gen consumed exactly 4.00 credits (kie's site advertises 3 — the balance delta says otherwise)
  'nano-banana-pro': 24,
  'omnihuman-1-5/subject-detection': 0, // FREE — empirical 2026-07-02: creditsConsumed=0 on a live run
  'omnihuman-1-5/human-identification': 0, // FREE — empirical 2026-09-22: creditsConsumed=0; returns resultObject.subject_status
  'z-image': 3,
  'ideogram/character': 5,
  'ideogram/character-edit': 5,
  'ideogram/v3-reframe': 5,
  'ideogram/v3-text-to-image': 5,
  'ideogram/v4-6-dev-text-to-image': 5,  // Ideogram 4.6 Dev (Dec 2026, #164) — per image by OUTPUT size: ≤ 2048×2048 px 5, larger 10 (see estimateCallCredits)
  'ideogram/v4-6-dev-edit': 5,
  'muse/image-2-0': 1,  // Muse Image 2.0 (Dec 2026, #173) — 1 cr per image at 1K or 2K — published, not live-verified 2026-12-29
  'ideogram/v3-edit': 5,
  'ideogram/v3-remix': 5,
  'ideogram/character-remix': 5,
  'qwen3/text-to-image': 4.8,      // flat 1K/2K (published, drift 2026-08-26)
  'qwen3/image-to-image': 4.8,     // + 0.5 cr per input image
  'qwen3/pro-text-to-image': 6.4,  // 1K; 2K 12
  'qwen3/pro-image-to-image': 6.4, // 1K; 2K 12; + 0.5 cr per input
  'qwen/text-to-image': 4,    // kie raised 3→4 cr/megapixel (drift watch 2026-08-10)
  'qwen/image-to-image': 4,   // kie raised 3→4 cr flat (drift watch 2026-08-10)
  'qwen/image-edit': 3,
  'qwen2/image-edit': 3,
  'qwen2/text-to-image': 3,
  'qwen2-1/text-to-image': 4,      // Qwen Image 2.1 (Sept 2026) — kie published: 4 cr @1K, 8 @2K; 1K empirically 4.0 (T2I + I2I, 2026-09-22)
  'qwen2-1/image-to-image': 4,     // same tiers
  'recraft/crisp-upscale': 0.5,   // kie cut 2→0.5 (drift watch 2026-09-28; empirically 0.5)
  'recraft/remove-background': 1, // kie cut 2→1 (drift watch 2026-09-22; empirically 1.0)
  'topaz/image-upscale': 4,
  'seedream/5-pro-text-to-image': 7,       // 1K/1.5K; 2K 14 (published, drift 2026-08-26)
  'seedream/5-pro-image-to-image': 7,      // + 0.5 cr per input image, first free
  'seedream/5-pro-layer-decomposition': 7, // PER OUTPUT LAYER incl. base (1K; 2K 14)
  'seedream/5-flash-text-to-image': 3.24,        // Seedream 5.0 Flash (Oct 2026) — kie published: 3.24 cr flat at 1K/1.5K/2K
  'seedream/5-flash-image-to-image': 3.24,
  'seedream/5-flash-layer-decomposition': 3.24,  // PER OUTPUT LAYER incl. base, any size
  // Seedream 5.5 (Nov 2026) — kie published: 3.6 cr @1K/1.5K, 6.3 @2K (the default size); every input image +1.44 cr.
  'seedream/5-5-text-to-image': 6.3,
  'seedream/5-5-image-to-image': 6.3,        // + 1.44 cr per input image (a 2K edit of one image = 7.74)
  'seedream/5-5-layer-decomposition': 6.3,   // PER OUTPUT LAYER incl. base (3.6 @1K/1.5K; auto bills as 2K) + 1.44 input
  // MiniMax H3 Image (Nov 2026) — kie published: billed by output pixels, 1.8 cr ≤ 4.5 MP (1K/2K), 5.5 cr ≤ 20 MP (4K).
  'minimax-h3/text-to-image': 1.8,
  'minimax-h3/image-edit': 1.8,              // + 0.5 cr per reference image, including the first
  // Kling Image 4.0 (Nov 2026, #144) — kie.ai/kling-image-4-0 pricingDesc, read 2026-11-23
  'kling-4-0/image': 11.3,                 // per OUTPUT image: 2k 11.3, 4k 17, 8k 28.3 (× count) + 0.5 per reference image / element
  'kling-4-0/long-image': 99,              // per long image — ecommerce 1k/2k: short 42.5/51, medium 84.5/99, long 141/155; webpage 99/107.5; + 0.5 per input image
  'kie/nsfw-moderation': 0.15,               // KIE NSFW Moderation (Nov 2026) — published: 0.15 cr per request (text, image or both; any scene); failed tasks free
  'kie/image-upscale': 1.5,                  // Kie Image Upscale (Nov 2026) — by OUTPUT pixels: 1.5 ≤ 4.19 MP, 4 ≤ 16.78 MP, 12 ≤ 67.11 MP
  'seedream/5-lite-text-to-image': 5,
  'seedream/5-lite-image-to-image': 5,
  'wan/2-7-image': 4.8,       // kie raised it (drift watch 2026-07-27; was 4)
  'wan/2-7-image-pro': 12,    // kie raised it (drift watch 2026-07-27; was 8)

  // ── Video Models (credits per second, unless noted) ──
  // Veo numbers empirically measured 2026-06-01 via single 8s 720p 16:9 T2V probes;
  // rates may vary with resolution/duration/aspect (see PRICING_ESTIMATED below).
  'veo-3/text-to-video': 31.25,       // 250 cr/8s ($1.25) — probed: veo3 slug
  'veo-3/image-to-video': 31.25,      // assumed same as T2V (kie buildBody sends identical model slug)
  'veo-3-fast/text-to-video': 21,     // 168 cr/8s ($0.84) — probed: veo3_fast slug (likely Veo 3.1 Fast)
  'veo-3-fast/image-to-video': 21,    // assumed same as T2V
  'veo-3-lite/text-to-video': 3.75,   // 30 cr/8s ($0.15) — probed: veo3_lite slug
  'veo-3-lite/image-to-video': 3.75,  // assumed same as T2V
  'runway/text-to-video': 2.4,        // 12 credits/5s ($0.06)
  'runway/aleph-edit': 6,
  'seedance-2/text-to-video': 25,     // 720p with video input, per second
  'seedance-2-fast/text-to-video': 20,// 720p with video input, per second
  'wan/text-to-video': 4,
  'wan/image-to-video': 4,
  'wan/flash-image-to-video': 6,   // measured 2026-08-05 (#69): 6× exactly 30 cr per 5s take at defaults; a second run averaged 8 cr/s — see PRICING_ESTIMATED
  'wan/video-to-video': 4,
  'wan/turbo-image-to-video': 2,
  'wan/turbo-text-to-video': 2,
  'wan/animate-move': 3,
  'wan/animate-replace': 3,
  'wan/speech-to-video': 3,
  'wan/3-0-video': 8,        // 480P sample default; 720P 16, 1080P 32. Billing = (input+output duration) x rate (published, drift 2026-08-26)
  'wan/3-0-video-prime': 12.2, // 480P default; 720P 25.2, 1080P 50.4
  'wan/2-7-text-to-video': 5,
  'wan/2-7-image-to-video': 5,
  'wan/2-7-video-edit': 5,
  'wan/2-7-reference-to-video': 5,
  'wan/2-5-text-to-video': 12,        // kie published: 12 cr/s @720p (default), 20 @1080p. Was 3
  'wan/2-5-image-to-video': 12,
  'wan/flash-video-to-video': 6,   // assumed same as flash I2V (#69) — never measured
  'hailuo/text-to-video': 8,
  'hailuo/text-to-video-standard': 4,
  'hailuo/image-to-video': 8,
  'hailuo/image-to-video-standard': 4,
  'minimax-h3/text-to-video': 8,       // kie halved (drift 2026-09-22): 768P 8, 2K 13 (was 16/26); input images 4 cr each. Empirical: 6s 768P T2V = 48.0 cr
  'minimax-h3/image-to-video': 8,      // same tiers
  'minimax-h3/reference-to-video': 8,  // same tiers; video refs billed at resolution rate
  'hailuo/2-3-image-to-video-pro': 8,
  'hailuo/2-3-image-to-video-standard': 4,
  'kling/text-to-video': 12.6,   // Kling 2.6 — kie published (drift 2026-11-16, #140): 63 cr / 5s without audio, 126 with (10s: 126 / 252). Was 10
  'kling/image-to-video': 12.6,  // same; sound=true doubles it to 25.2 cr/s (see PRICE_TIERS)
  'kling/motion-control': 12.6,  // Kling 2.6 MC — kie published 2026-11-16: 12.6 cr/s @720P (20.2 @1080P, not exposed here). Was 10
  'kling-3-omni/text-to-video': 14,      // O3, 720p no-audio default; audio 18, 1080p 18/23, 4K 67 (published, drift 2026-08-26)
  'kling-3-omni/image-to-video': 14,     // same tiers
  'kling-3-omni/reference-to-video': 14, // same tiers (+video-input 20/27)
  'kling-3-omni/transformation': 20,     // 720p default; 1080p 27, 4K 67 — video input required
  'kling-3/video': 12,
  'kling-3/motion-control': 12,
  // Kling V2.1 — kie published (kie.ai/kling/v2-1, read 2026-11-16, #134): Standard 50.5 cr / 5s, Pro 88 (10s = double). Master retired upstream 2026-11-23 (410, #145).
  'kling/v2-1-standard': 10.1,        // 50.5 credits/5s (was 5)
  'kling/v2-1-pro': 17.6,             // 88 credits/5s (was 10)
  'kling/v2-5-turbo-text-to-video': 8,
  'kling/v2-5-turbo-image-to-video': 8,
  'kling/ai-avatar-standard': 5,
  'kling/ai-avatar-pro': 10,
  'grok-imagine/text-to-video': 4.5,  // kie published tiers 2.4/4.5/8 cr/s (480/720/1080p); entry default 720p (drift 2026-08-10)
  'grok-imagine/image-to-video': 2.4, // same tiers; entry default 480p (drift 2026-08-10)
  'grok-imagine/upscale': 10,         // flat — kie published 10 cr/upscale (was 5)
  'grok-imagine/extend': 3,
  'bytedance/v1-pro-text-to-video': 6,
  'bytedance/v1-pro-image-to-video': 6,
  'bytedance/v1-pro-fast-image-to-video': 4,
  'bytedance/v1-lite-text-to-video': 4.5,  // kie published tiers 2/4.5/10 cr/s (480/720/1080p); entry default 720p (drift 2026-08-10)
  'bytedance/v1-lite-image-to-video': 4.5, // same tiers, same 720p default (drift 2026-08-10)
  'topaz/video-upscale': 8,           // flat
  'video/upscale': 3,                 // Kie Video Upscale (Nov 2026) — per second of INPUT video: 1080P 1.5, 2K 3 (default), 4K 6
  'infinitalk/from-audio': 4,
  // ── HappyHorse 1.0 (NEW April 2026) ──
  'happyhorse/text-to-video': 48,      // kie published (2026-07-12): 28 cr/s @720p, 48 @1080p (default). Was an 8 cr/s guess
  'happyhorse/image-to-video': 48,
  'happyhorse/reference-to-video': 48,
  'happyhorse/video-edit': 48,       // 28 @720p / 48 @1080p (default)
  // ── HappyHorse 1.1 (June 2026) — kie published: 22.5 cr/s @720p, 29 cr/s @1080p; default is 1080p ──
  'happyhorse-1-1/text-to-video': 29,
  'happyhorse-1-1/image-to-video': 29,
  'happyhorse-1-1/reference-to-video': 29,
  // ── Kling 3.0 Turbo (June 2026) — kie published: 18 cr/s @720p (default), 22.5 cr/s @1080p ──
  'kling/v3-turbo-text-to-video': 18,
  'kling/v3-turbo-image-to-video': 18,
  // ── Seedance 2 Mini (June 2026) — kie published: 20.5 cr/s @720p (default) / 9.5 @480p, no video input; 12.5/6 with video input.
  //    480p rate empirically confirmed 2026-07-02: one 4s 480p T2V consumed exactly 38.00 credits (9.5 cr/s). ──
  'bytedance/seedance-2-mini': 8.2,  // kie cut prices (drift 2026-08-26): 480p 2.4 (w/video-input)/3.8, 720p 5/8.2 — table = 720p no-video default (was 20.5)
  // ── Grok Imagine Video 1.5 preview (June 2026) — 3 cr/s @720p (default), 1.6 cr/s @480p.
  //    720p rate empirically confirmed 2026-07-02: one 4s 720p I2V consumed exactly 12.00 credits (3 cr/s). ──
  'grok-imagine-video-1-5-preview': 3,
  // ── Seedance 2.5 (July 2026) — kie pricing UNPUBLISHED at launch; 25 cr/s placeholder
  //    matching Seedance 2.0. Runtime [actual] creditsConsumed is ground truth. ──
  'bytedance/seedance-2-5-draft': 158, // Oct 2026 — 1080p upgrade of a draft: standard 1080p rate (158/s no video input, 95 with) × the draft's duration
  'vidu-q4/image-to-video': 15.2,      // Vidu Q4 (Oct 2026) — published per second: 540p 7.2, 720p 15.2 (default), 1080p 19.2, 2K 30.4, 4K 62.4
  'vidu-q4/reference-to-video': 15.2,  // same tiers
  'bytedance/seedance-2-5-flash': 41,  // Seedance 2.5 Flash (Nov 2026) — kie published (beta): 480p 18.5, 720p 41 cr/s; with reference video 11.5 / 25.5 × (input + output)
  'bytedance/seedance-2-6': 66.5,  // Seedance 2.6 (Dec 2026, #166) — published (beta): 720p 66.5 / 1080p 167.5 / 4k 267 cr/s; with reference video 40.5 / 100.5 / 165.5 × (input + output) — not live-verified 2026-12-21
  'bytedance/seedance-2-5': 63,  // kie published 2026-08: 480p 28 (17 w/video-input), 720p 63 (38 w/video); entry default 720p. 480p rate empirically confirmed: 4s cost exactly 112 cr
  // ── PixVerse V6 (added July 2026) — kie published per-second tiers; table = 720p no-audio default.
  //    T2V/I2V/transition/extend: 360p 4.0/5.6, 540p 5.6/7.2, 720p 7.2/9.6, 1080p 14.4/18.4 (no-audio/audio).
  //    Fusion R2V: 360p 4.5/6.3, 540p 6.3/8.1, 720p 8.1/10.8, 1080p 16.2/20.7. ──
  'pixverse-v6/text-to-video': 7.2,
  'pixverse-v6/image-to-video': 7.2,
  'pixverse-v6/transition': 7.2,
  'pixverse-v6/extend': 7.2,
  'pixverse-v6/reference-to-video': 8.1,
  // ── OmniHuman 1.5 — kie published: 27 cr/s (billed on output = audio length) ──
  'omnihuman-1-5': 27,
  'longcat/avatar-1-6': 12,           // LongCat Avatar 1.6 (Dec 2026) — published: 6 / 12 cr/s at 480p / 720p (default), billed on output (= audio) length
  'omnihuman-2-0': 14,                 // Oct 2026 — published: 14 cr/s, billed on output (= audio) duration, 720p
  'kling-4/reference-to-video': 28.5,  // Kling 4.0 (Oct 2026) — 720p 28.5 / 1080p 42.5 cr/s; with video input 17 / 25.5 cr/s × (input + output)
  'kling-4/keyframe-to-video': 28.5,   // 720p 28.5 / 1080p 42.5 cr/s on output duration
  'kling-4-flash/reference-to-video': 17, // Kling 4.0 Flash (Nov 2026) — 720p only: 17 cr/s, 11.3 with video input (× input + output)
  'kling-4-flash/image-to-video': 17,
  'kling-4-5-preview/text-to-video': 11.8,  // Kling 4.5 Preview (Dec 2026, #165) — 480p 11.8 (MCP default) / 1080p 44.2 cr/s (promo 8.8 / 35.4 ended, #170) — published, not live-verified 2026-12-29
  'kling-4-5-preview/image-to-video': 11.8,
  'kling-4-5-preview/reference-to-video': 11.8,  // R2V (#171) — same tiers
  'muse/video-2-0': 6,                      // Muse Video 2.0 (Dec 2026, #167) — 720p only, 6 cr/s of output — published, not live-verified 2026-12-21
  // LTX 2.5 (Nov 2026, #143) — kie published: Fast 10.8 / 15.6 / 22.8 cr/s (720p / 1080p / 1440p), Pro 14.4 / 20.4 (720p / 1080p); default 1080p; fps free. Audio-to-video is billed on the real output length.
  'ltx/2-5-fast-text-to-video': 15.6,
  'ltx/2-5-fast-image-to-video': 15.6,
  'ltx/2-5-fast-audio-to-video': 15.6,
  'ltx/2-5-pro-text-to-video': 20.4,
  'ltx/2-5-pro-image-to-video': 20.4,
  'pixverse-v7/text-to-video': 14.2,     // PixVerse V7 (Dec 2026, #161) — 480p 7.2 / 720p 14.2 (MCP default) / 1080p 28.4 / 2K 53.4 cr/s; audio free — published, not live-verified 2026-12-15
  'pixverse-v7/image-to-video': 14.2,
  'happywan/video': 10,                  // HappyWan (Dec 2026, #158) — 480P 10 (MCP default) / 720P 20 / 1080P 40 cr/s; input reference video billed at the same rate — published, not live-verified 2026-12-15
  'happywan/video-prime': 13.6,          // 480P 13.6 / 720P 28 / 1080P 56 cr/s output; input reference video 8.16 / 16.8 / 33.6 cr/s
  'pixverse-v6-max/text-to-video': 8.8,   // PixVerse V6 Max (Oct 2026) — 720p no-audio default; see PRICE_TIERS
  'pixverse-v6-max/image-to-video': 8.8,
  // ── Volcengine lip-sync — kie published: 8 cr/s of generated video (follows audio duration) ──
  'volcengine/video-to-video-lip-sync': 8,
  // ── Gemini Omni (Google, May 2026) ──
  'gemini-omni/video': 13.125,            // kie published (2026-09-22): 720P/1080P 63/84/105/126 cr for 4/6/8/10s, 4K +84; video input flat 168 (4K 252). Table = 8s 720P default (105/8)
  'gemini-omni/flash-1-1': 13.125,         // Gemini Omni 1.1 Flash (Sept 2026) — unpublished; 2026-09-22: a 4s @360p submit held 63 cr (= Omni video's 4s price, so 360p looks NOT cheaper), but that run failed upstream (timeout) and was refunded — output + final charge unverified. Table = 8s default like Omni video
  'gemini-omni/flash-1-2': 9,              // Gemini Omni 1.2 Flash (Nov 2026) — kie published per second: 360p 4, 720p 9 (default), 1080p 10, 4K 22; a video edit bills the input clip's length
  'gemini-omni/flash-1-2-extend': 9,       // per ADDED second: 360p 4, 720p 9 (follows the source resolution; table assumes 720p)
  'gemini-omni/voice-create': 5,          // flat per voice
  'gemini-omni/character-create': 5,      // flat per character

  // ── Audio Models ──
  'suno-music': 12,                   // flat per request (kie published Oct 2026; was 10)
  'suno/extend-music': 12,
  'suno/cover-audio': 12,
  'suno/add-instrumental': 12,
  'suno/add-vocals': 12,
  'suno/replace-section': 5,
  'suno/generate-lyrics': 0.4,   // live 2026-10-05: 0.4
  'suno/convert-to-wav': 0.4,    // live 2026-10-05: 0.4
  'suno/separate-vocals': 10,    // separate_vocal; split_stem 50 (published). live 2026-10-05: 10
  'suno/generate-midi': 5,
  'suno/create-music-video': 2,  // live 2026-10-05: 2
  'suno/generate-sounds': 2.5,   // live 2026-10-05: 2.5
  'suno/generate-speech': 12,    // Suno Speech (Nov 2026) — flat per request (kie published)
  'suno/generate-persona': 0,    // free (published)
  'suno/generate-mashup': 12,
  // ── Suno Voice API (custom voice cloning, #20) ──
  'suno/voice-validate': 0,    // "Generate Voice" — free (kie marketing 2026-07-12)
  'suno/voice-generate': 0,    // "Generate Voice is free" (kie published Oct 2026)
  'suno/voice-regenerate': 5,  // estimate
  'suno/boost-style': 0.4,       // live 2026-10-05: 0.4
  'suno/timestamped-lyrics': 0.5,
  'suno/cover-art': 0,            // free (published; live 2026-10-05: 0)
  'suno/upload-extend': 12,
  // Gemini TTS (July 2026) — token-priced upstream (140 cr/1M input, 2800 cr/1M audio-out;
  // Google bills 25 audio tokens/sec → ~4.2 cr per MINUTE of audio). Value below ≈ 1 minute.
  'google/gemini-3-1-flash-tts': 4.2,
  'google/gemini-2-5-pro-tts': 4.2,
  // Gemini 3.8 TTS (Sept 2026) — kie limited-time pricing until 2026-12-31: Flash 70 in / 1260 out, Flash Lite 70 / 840 cr per 1M tokens.
  // Same ~1 minute basis as above. Empirical, same 25-word line: 3.1 Flash 1.38 cr, 3.8 Flash 0.82, 3.8 Flash Lite 0.29.
  'google/gemini-3-8-flash-tts': 1.89,
  'google/gemini-3-8-flash-lite-tts': 1.26,
  'elevenlabs/text-to-speech-turbo-2-5': 6,  // per 1000 chars, ceil-rounded (empirical 2026-06-11: 35/150/600 chars→6, 1500→12, 3000→18)
  'elevenlabs/text-to-speech-multilingual-v2': 12, // per 1000 chars, ceil-rounded (empirical 2026-06-11: 33/150 chars→12, 1500→24)
  'elevenlabs/text-to-dialogue-v3': 14, // per 1000 chars, linear no rounding (empirical 2026-06-11: 67 chars→0.98, 1330→18.62)
  'elevenlabs/audio-isolation': 3,     // flat
  'elevenlabs/speech-to-text': 3,
  'nvidia/nemotron-3-5-transcribe': 0.3, // PER MINUTE of audio (0.005 cr/s, published Nov 2026) — speech_to_text default      // flat
  // ── Utility ──
  'upload-file': 0,                    // free
  'veo/extend': 31.25,                 // per second, assumed same as veo quality
  'veo/1080p': 5,                      // flat per upscale (empirical 2026-06-01)
  'veo/4k': 120,                       // flat per upscale (empirical 2026-06-01)
  'runway/extend': 6,                  // per second
};

// Resolution/size-tiered prices (credits per image, or per second for video),
// keyed by registry id. `opt` names the model_options field that picks the tier;
// a missing value falls back to the flat PRICING entry. Used by the
// estimate_only / max_credits guard (estimateCallCredits in server.mjs).
export const PRICE_TIERS = {
  'nano-banana-2': { opt: 'resolution', prices: { '1K': 8, '2K': 12, '4K': 18 } },
  'nano-banana-2-1': { opt: 'resolution', prices: { '1K': 4, '2K': 6, '4K': 9 } },
  'nano-banana-3': { opt: 'resolution', prices: { '1K': 4, '2K': 6, '4K': 9, '8K': 18 } },
  'nano-banana-3-upscale': { opt: 'resolution', prices: { '2K': 6, '4K': 9, '8K': 18 } },
  'nano-banana-3-layer-decomposition': { opt: 'resolution', prices: { '1K': 4, '2K': 6, '4K': 9, '8K': 18 } },
  'nano-banana-3-segment': { opt: 'resolution', prices: { '1K': 4, '2K': 6, '4K': 9, '8K': 18 } },
  'pixverse-v7/text-to-video': { opt: 'quality', prices: { '480p': 7.2, '720p': 14.2, '1080p': 28.4, '2k': 53.4 } },
  'pixverse-v7/image-to-video': { opt: 'quality', prices: { '480p': 7.2, '720p': 14.2, '1080p': 28.4, '2k': 53.4 } },
  // inputVideo: reference-video seconds are billed on top of the output, at their own per-second rate.
  'happywan/video': { opt: 'resolution', prices: { '480P': 10, '720P': 20, '1080P': 40 }, inputVideo: { opt: 'reference_video_urls', prices: { '480P': 10, '720P': 20, '1080P': 40 } } },
  'happywan/video-prime': { opt: 'resolution', prices: { '480P': 13.6, '720P': 28, '1080P': 56 }, inputVideo: { opt: 'reference_video_urls', prices: { '480P': 8.16, '720P': 16.8, '1080P': 33.6 } } },
  'flux-3/klein-text-to-image': { opt: 'resolution', prices: { '1K': 1.6, '2K': 2.5, '4K': 6.5 } },
  'flux-3/klein-edit-image': { opt: 'resolution', prices: { '1K': 1.6, '2K': 2.5, '4K': 6.5 } },
  'gpt-image-2-5/flare-text-to-image': { opt: 'resolution', prices: { '1K': 6, '2K': 10, '4K': 16 } },
  'gpt-image-2-5/flare-image-to-image': { opt: 'resolution', prices: { '1K': 6, '2K': 10, '4K': 16 } },
  'gpt-image-2-5/sunburst-text-to-image': { opt: 'resolution', prices: { '1K': 6, '2K': 10, '4K': 16 } },
  'gpt-image-2-5/sunburst-image-to-image': { opt: 'resolution', prices: { '1K': 6, '2K': 10, '4K': 16 } },
  'qwen2-1/text-to-image': { opt: 'resolution', prices: { '1K': 4, '2K': 8 } },
  'qwen2-1/image-to-image': { opt: 'resolution', prices: { '1K': 4, '2K': 8 } },
  'qwen3/pro-text-to-image': { opt: 'resolution', prices: { '1K': 6.4, '2K': 12 } },
  'qwen3/pro-image-to-image': { opt: 'resolution', prices: { '1K': 6.4, '2K': 12 } },
  'seedream/5-pro-text-to-image': { opt: 'size', prices: { '1K': 7, '1.5K': 7, '2K': 14 } },
  'seedream/5-pro-image-to-image': { opt: 'size', prices: { '1K': 7, '1.5K': 7, '2K': 14 } },
  'seedream/5-5-text-to-image': { opt: 'size', prices: { '1K': 3.6, '1.5K': 3.6, '2K': 6.3 } },
  'seedream/5-5-image-to-image': { opt: 'size', prices: { '1K': 3.6, '1.5K': 3.6, '2K': 6.3 }, perInputImage: 1.44 },
  'minimax-h3/text-to-image': { opt: 'resolution', prices: { '2K': 1.8, '1K': 1.8, '4K': 5.5 } },
  'minimax-h3/image-edit': { opt: 'resolution', prices: { '2K': 1.8, '1K': 1.8, '4K': 5.5 }, perInputImage: 0.5 },
  'kling-4-0/image': { opt: 'resolution', prices: { '2k': 11.3, '4k': 17, '8k': 28.3 } },  // × count, + 0.5 per reference (see estimateCallCredits)
  // video — credits per second
  'kling/text-to-video': { opt: 'duration', prices: { '5': 12.6, '10': 12.6 }, audio: { opt: 'sound', prices: { '5': 25.2, '10': 25.2 } } },
  'kling/image-to-video': { opt: 'duration', prices: { '5': 12.6, '10': 12.6 }, audio: { opt: 'sound', prices: { '5': 25.2, '10': 25.2 } } },
  'bytedance/seedance-2-6': { opt: 'resolution', prices: { '720p': 66.5, '1080p': 167.5, '4k': 267 }, videoInput: { opt: 'reference_video_urls', prices: { '720p': 40.5, '1080p': 100.5, '4k': 165.5 } } },
  'bytedance/seedance-2-5-flash': { opt: 'resolution', prices: { '480p': 18.5, '720p': 41 }, videoInput: { opt: 'reference_video_urls', prices: { '480p': 11.5, '720p': 25.5 } } },
  'gemini-omni/flash-1-2': { opt: 'resolution', prices: { '360p': 4, '720p': 9, '1080p': 10, '4k': 22 } },
  'vidu-q4/image-to-video': { opt: 'resolution', prices: { '540p': 7.2, '720p': 15.2, '1080p': 19.2, '2k': 30.4, '4k': 62.4 } },
  'vidu-q4/reference-to-video': { opt: 'resolution', prices: { '540p': 7.2, '720p': 15.2, '1080p': 19.2, '2k': 30.4, '4k': 62.4 } },
  'bytedance/seedance-2-5': { opt: 'resolution', prices: { '480p': 28, '720p': 63, '1080p': 158 } },
  'minimax-h3/text-to-video': { opt: 'resolution', prices: { '768P': 8, '2K': 13 } },
  'minimax-h3/image-to-video': { opt: 'resolution', prices: { '768P': 8, '2K': 13 } },
  'minimax-h3/reference-to-video': { opt: 'resolution', prices: { '768P': 8, '2K': 13 } },
  'grok-imagine/text-to-video': { opt: 'resolution', prices: { '480p': 2.4, '720p': 4.5, '1080p': 8 } },
  'grok-imagine/image-to-video': { opt: 'resolution', prices: { '480p': 2.4, '720p': 4.5, '1080p': 8 } },
  'wan/3-0-video': { opt: 'resolution', prices: { '480P': 8, '720P': 16, '1080P': 32 } },
  'kling-4/reference-to-video': { opt: 'resolution', prices: { '720p': 28.5, '1080p': 42.5 }, videoInput: { opt: 'video_urls', prices: { '720p': 17, '1080p': 25.5 } } },
  'kling-4-5-preview/text-to-video': { opt: 'resolution', prices: { '480p': 11.8, '1080p': 44.2 } },
  'kling-4-5-preview/image-to-video': { opt: 'resolution', prices: { '480p': 11.8, '1080p': 44.2 } },
  'kling-4-5-preview/reference-to-video': { opt: 'resolution', prices: { '480p': 11.8, '1080p': 44.2 } },
  // Ideogram 4.6 Dev: tier by OUTPUT pixels (custom width × height > 2048 × 2048 = 4K); never set by the caller.
  'ideogram/v4-6-dev-text-to-image': { opt: 'size_tier', prices: { '2K': 5, '4K': 10 } },
  'ideogram/v4-6-dev-edit': { opt: 'size_tier', prices: { '2K': 5, '4K': 10 } },
  'kling-4/keyframe-to-video': { opt: 'resolution', prices: { '720p': 28.5, '1080p': 42.5 } },
  'ltx/2-5-fast-text-to-video': { opt: 'resolution', prices: { '720p': 10.8, '1080p': 15.6, '1440p': 22.8 } },
  'ltx/2-5-fast-image-to-video': { opt: 'resolution', prices: { '720p': 10.8, '1080p': 15.6, '1440p': 22.8 } },
  'ltx/2-5-fast-audio-to-video': { opt: 'resolution', prices: { '720p': 10.8, '1080p': 15.6, '1440p': 22.8 } },
  'longcat/avatar-1-6': { opt: 'resolution', prices: { '480p': 6, '720p': 12 } },
  'ltx/2-5-pro-text-to-video': { opt: 'resolution', prices: { '720p': 14.4, '1080p': 20.4 } },
  'ltx/2-5-pro-image-to-video': { opt: 'resolution', prices: { '720p': 14.4, '1080p': 20.4 } },
  'kling-4-flash/reference-to-video': { opt: 'resolution', prices: { '720p': 17 }, videoInput: { opt: 'video_urls', prices: { '720p': 11.3 } } },
  'gpt-image-2-6/flare-text-to-image': { opt: 'resolution', prices: { '1K': 6.2, '2K': 8.3, '4K': 17.6 } },
  'gpt-image-2-6/sunburst-text-to-image': { opt: 'resolution', prices: { '1K': 6.2, '2K': 8.3, '4K': 17.6 } },
  'gpt-image-2-6/flare-image-to-image': { opt: 'resolution', prices: { '1K': 10.1, '2K': 12.2, '4K': 21.5 } },
  'gpt-image-2-6/sunburst-image-to-image': { opt: 'resolution', prices: { '1K': 10.1, '2K': 12.2, '4K': 21.5 } },
  'pixverse-v6-max/text-to-video': { opt: 'quality', prices: { '360p': 4.8, '540p': 7.2, '720p': 8.8, '1080p': 17.6 }, audio: { opt: 'generate_audio_switch', prices: { '360p': 7.2, '540p': 8.8, '720p': 12, '1080p': 22.4 } } },
  'pixverse-v6-max/image-to-video': { opt: 'quality', prices: { '360p': 4.8, '540p': 7.2, '720p': 8.8, '1080p': 17.6 }, audio: { opt: 'generate_audio_switch', prices: { '360p': 7.2, '540p': 8.8, '720p': 12, '1080p': 22.4 } } },
  'pixverse-v6/text-to-video': { opt: 'quality', prices: { '360p': 4, '540p': 5.6, '720p': 7.2, '1080p': 14.4 }, audio: { opt: 'generate_audio_switch', prices: { '360p': 5.6, '540p': 7.2, '720p': 9.6, '1080p': 18.4 } } },
  'pixverse-v6/image-to-video': { opt: 'quality', prices: { '360p': 4, '540p': 5.6, '720p': 7.2, '1080p': 14.4 }, audio: { opt: 'generate_audio_switch', prices: { '360p': 5.6, '540p': 7.2, '720p': 9.6, '1080p': 18.4 } } },
};

export const PRICING_ESTIMATED = new Set([
  'minimax-h3/text-to-video', 'minimax-h3/image-to-video', 'minimax-h3/reference-to-video',  // resolution-tiered + per-image surcharges
  'qwen3/pro-text-to-image', 'qwen3/pro-image-to-image',  // 2K tier doubles
  'seedream/5-pro-text-to-image', 'seedream/5-pro-image-to-image', 'seedream/5-pro-layer-decomposition',  // size-tiered / per-layer billing
  'wan/3-0-video', 'wan/3-0-video-prime',  // resolution-tiered + input-duration billing, published not empirical
  'kling-3-omni/text-to-video', 'kling-3-omni/image-to-video', 'kling-3-omni/reference-to-video', 'kling-3-omni/transformation',  // resolution/audio-tiered, published not yet empirical
  'grok-imagine/text-to-video',        // resolution-tiered 2.4/4.5/8 cr/s — table prices the 720p default
  'grok-imagine/image-to-video',       // same tiers — table prices the 480p default
  'bytedance/v1-lite-text-to-video',   // resolution-tiered 2/4.5/10 cr/s — table prices the 720p default
  'bytedance/v1-lite-image-to-video',  // same tiers and default
  'wan/flash-image-to-video',   // #69: measured 6-8 cr/s (varies — possibly by input size); kie publishes no rate
  'wan/flash-video-to-video',   // #69: assumed same as flash I2V
  'bytedance/seedance-2-5', 'bytedance/seedance-2-5-draft', 'bytedance/seedance-2-5-flash',  // Flash: published "beta" prices
  'gemini-omni/flash-1-2', 'gemini-omni/flash-1-2-extend',  // published, not yet measured; extend follows the source resolution
  'seedream/5-5-text-to-image', 'seedream/5-5-image-to-image', 'seedream/5-5-layer-decomposition',  // size-tiered + per-input billing
  'kling-4-0/image', 'kling-4-0/long-image',  // published; live 2026-11-23 matched at 2k (11.3, +0.5 per ref) and ecommerce short 1k (43) — other tiers unmeasured
  'minimax-h3/text-to-image', 'minimax-h3/image-edit', 'kie/image-upscale', 'video/upscale',  // pixel- / duration-billed, published not measured
  'kling/v2-1-standard', 'kling/v2-1-pro',  // re-priced from kie's page 2026-11-16, not measured
  'vidu-q4/image-to-video', 'vidu-q4/reference-to-video',
  'ltx/2-5-fast-text-to-video', 'ltx/2-5-fast-image-to-video', 'ltx/2-5-fast-audio-to-video', 'ltx/2-5-pro-text-to-video', 'ltx/2-5-pro-image-to-video',  // published; live 2026-11-23 matched at 720p (Fast T2V 64.8 / 6 s, Pro I2V 86.4 / 6 s, A2V 32.4 / 3 s) — 1080p/1440p unmeasured
  'kling-4/reference-to-video', 'kling-4/keyframe-to-video', 'kling-4-flash/reference-to-video', 'kling-4-flash/image-to-video',
  'gpt-image-2-6/flare-text-to-image', 'gpt-image-2-6/flare-image-to-image', 'gpt-image-2-6/sunburst-text-to-image', 'gpt-image-2-6/sunburst-image-to-image',  // token-billed
  'nvidia/nemotron-3-5-transcribe', 'pixverse-v6-max/text-to-video', 'pixverse-v6-max/image-to-video', 'omnihuman-2-0',
  'pixverse-v6/text-to-video',
  'pixverse-v6/image-to-video',
  'pixverse-v6/transition',
  'pixverse-v6/extend',
  'pixverse-v6/reference-to-video',
  'google/gemini-3-1-flash-tts',
  'google/gemini-2-5-pro-tts',
  'google/gemini-3-8-flash-tts',
  'google/gemini-3-8-flash-lite-tts',
  'wan/2-5-text-to-video',
  'wan/2-5-image-to-video',
  'suno/voice-regenerate',
  'happyhorse/text-to-video',
  'happyhorse/image-to-video',
  'happyhorse/reference-to-video',
  'happyhorse/video-edit',
  'gemini-omni/video',
  'gemini-omni/flash-1-1',
  'nano-banana-2', 'nano-banana-2-1',  // resolution-tiered; table prices 1K
  'nano-banana-3-layer-decomposition', 'nano-banana-3-segment',  // per-output-image billing, published not live-verified 2026-12-15
  'bytedance/seedance-2-6', 'kling-4-5-preview/text-to-video', 'kling-4-5-preview/image-to-video', 'muse/video-2-0',  // published price, not live-verified 2026-12-21
  'kling-4-5-preview/reference-to-video', 'muse/image-2-0',  // published price, not live-verified 2026-12-29 (Kling 4.5 T2V/I2V re-priced the same day, #170)
  'pixverse-v7/text-to-video', 'pixverse-v7/image-to-video',  // published, not live-verified 2026-12-15
  'happywan/video', 'happywan/video-prime',  // output + input-video billing, published not live-verified 2026-12-15
  'nano-banana-3', 'nano-banana-3-upscale',  // published price, not live-verified 2026-12-14 (1K/2K/4K/8K = 4/6/9/18)
  'flux-3/klein-text-to-image', 'flux-3/klein-edit-image',  // resolution-tiered 1.6/2.5/6.5
  'gpt-image-2-5/flare-text-to-image', 'gpt-image-2-5/flare-image-to-image',  // resolution-tiered 6/10/16
  'gpt-image-2-5/sunburst-text-to-image', 'gpt-image-2-5/sunburst-image-to-image',
  'qwen2-1/text-to-image', 'qwen2-1/image-to-image',  // 2K doubles
  // v4.1.0 additions: kie publishes per-second rates for these, but the rate varies by
  // resolution (and for seedance-2-mini by video-input presence) — the single number in
  // PRICING assumes the default config, so flag it as an estimate.
  'happyhorse-1-1/text-to-video',
  'happyhorse-1-1/image-to-video',
  'happyhorse-1-1/reference-to-video',
  'kling/v3-turbo-text-to-video',
  'kling/v3-turbo-image-to-video',
  'bytedance/seedance-2-mini',
  'grok-imagine-video-1-5-preview',
  'omnihuman-1-5',
  'veo-3/text-to-video',
  'veo-3/image-to-video',
  'veo-3-fast/text-to-video',
  'veo-3-fast/image-to-video',
  'veo-3-lite/text-to-video',
  'veo-3-lite/image-to-video',
  'veo/extend',
  'veo/1080p',
  'veo/4k',
]);

export const PROMPT_CAPS = {
  // PixVerse V6 (docs: 3-5000 chars)
  'pixverse-v6/text-to-video': 5000, 'pixverse-v6/image-to-video': 5000,
  'pixverse-v6/transition': 5000, 'pixverse-v6/reference-to-video': 5000, 'pixverse-v6/extend': 5000,
  // 800 — the tightest documented caps in the catalog
  'qwen2/text-to-image': 800,
  'qwen2/image-edit': 800,
  'wan/2-5-text-to-video': 800,
  'wan/2-5-image-to-video': 800,
  // 1500
  'hailuo/02-text-to-video-pro': 1500,
  'hailuo/02-text-to-video-standard': 1500,
  'hailuo/02-image-to-video-pro': 1500,
  'hailuo/02-image-to-video-standard': 1500,
  'wan/2-6-flash-image-to-video': 1500,
  'wan/2-6-flash-video-to-video': 1500,
  // 2000-3000
  'qwen/image-edit': 2000,
  'seedream/5-lite-text-to-image': 3000,
  // 5000 — the common ceiling
  'google/imagen4': 5000, 'google/imagen4-fast': 5000, 'google/imagen4-ultra': 5000,
  'google/nano-banana': 5000, 'google/nano-banana-edit': 5000,
  'ideogram/v3-text-to-image': 5000, 'ideogram/v3-edit': 5000, 'ideogram/v3-remix': 5000,
  'ideogram/character': 5000, 'ideogram/character-edit': 5000, 'ideogram/character-remix': 5000,
  'qwen/text-to-image': 5000, 'qwen/image-to-image': 5000,
  'wan/2-7-image': 5000, 'wan/2-7-image-pro': 5000,
  'wan/2-6-text-to-video': 5000, 'wan/2-6-image-to-video': 5000, 'wan/2-6-video-to-video': 5000,
  'wan/2-7-text-to-video': 5000, 'wan/2-7-image-to-video': 5000, 'wan/2-7-videoedit': 5000, 'wan/2-7-r2v': 5000,
  'wan/2-2-a14b-text-to-video-turbo': 5000, 'wan/2-2-a14b-image-to-video-turbo': 5000, 'wan/2-2-a14b-speech-to-video-turbo': 5000,
  'hailuo/2-3-image-to-video-pro': 5000, 'hailuo/2-3-image-to-video-standard': 5000,
  'kling/v2-1-standard': 5000, 'kling/v2-1-pro': 5000,
  'kling/ai-avatar-standard': 5000, 'kling/ai-avatar-pro': 5000,
  'infinitalk/from-audio': 5000,
  'happyhorse/text-to-video': 5000, 'happyhorse/image-to-video': 5000,
  'happyhorse/reference-to-video': 5000, 'happyhorse/video-edit': 5000,
  'grok-imagine/text-to-video': 5000, // stated in prose, not schema
  // 10000+
  'bytedance/v1-pro-text-to-video': 10000, 'bytedance/v1-pro-image-to-video': 10000,
  'bytedance/v1-pro-fast-image-to-video': 10000,
  'bytedance/v1-lite-text-to-video': 10000, 'bytedance/v1-lite-image-to-video': 10000,
  'bytedance/seedance-2': 20000, 'bytedance/seedance-2-fast': 20000,
  'gpt-image-2-5-flare-text-to-image': 20000, 'gpt-image-2-5-flare-image-to-image': 20000,
  'gpt-image-2-5-sunburst-text-to-image': 20000, 'gpt-image-2-5-sunburst-image-to-image': 20000,
  'qwen2-1/text-to-image': 5000, 'qwen2-1/image-to-image': 5000,
};

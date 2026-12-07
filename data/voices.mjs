// Extracted from server.mjs for reviewability (issue #46). Pure data — no
// server-scope references. Imported (and re-exported) by server.mjs.


// kie.ai's ElevenLabs voice set — the SAME 20 voices for every ElevenLabs model
// (Turbo 2.5, Multilingual V2, Text-to-Dialogue V3, Eleven v4 / v4 Turbo).
// From docs.kie.ai/market/elevenlabs/* (2026-12-07). kie cut the older ~67-voice
// catalog: its default, James, now fails with "Invalid voice_id".
// Previews: https://static.aiquickdraw.com/elevenlabs/voice/<id>.mp3
export const ELEVENLABS_VOICES = [
  { id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam', vibe: 'Dominant, Firm' },
  { id: 'Xb7hH8MSUJpSbSDYk0k2', name: 'Alice', vibe: 'Clear, Engaging Educator' },
  { id: 'pqHfZKP75CvOlQylNhV4', name: 'Bill', vibe: 'Wise, Mature, Balanced' },
  { id: 'nPczCjzI2devNBz1zQrb', name: 'Brian', vibe: 'Deep, Resonant and Comforting' },
  { id: 'N2lVS1w4EtoT3dr4eOWO', name: 'Callum', vibe: 'Husky Trickster' },
  { id: 'IKne3meq5aSn9XLyUdCD', name: 'Charlie', vibe: 'Deep, Confident, Energetic' },
  { id: 'iP95p4xoKVk53GoZ742B', name: 'Chris', vibe: 'Charming, Down-to-Earth' },
  { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel', vibe: 'Steady Broadcaster' },
  { id: 'cjVigY5qzO86Huf0OWal', name: 'Eric', vibe: 'Smooth, Trustworthy' },
  { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George', vibe: 'Warm, Captivating Storyteller' },
  { id: 'SOYHLrjzK2X1ezoPC6cr', name: 'Harry', vibe: 'Fierce Warrior' },
  { id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica', vibe: 'Playful, Bright, Warm' },
  { id: 'FGY2WhTYpPnrIDTdsKH5', name: 'Laura', vibe: 'Enthusiast, Quirky Attitude' },
  { id: 'TX3LPaxmHKxFdv7VOQHJ', name: 'Liam', vibe: 'Energetic, Social Media Creator' },
  { id: 'pFZP5JQG7iQjIQuC4Bku', name: 'Lily', vibe: 'Velvety Actress' },
  { id: 'XrExE9yKIg1WjnnlVkGX', name: 'Matilda', vibe: 'Knowledgable, Professional' },
  { id: 'SAz9YHcvj6GT2YYXdXww', name: 'River', vibe: 'Relaxed, Neutral, Informative' },
  { id: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger', vibe: 'Laid-Back, Casual, Resonant' },
  { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', vibe: 'Mature, Reassuring, Confident' },
  { id: 'bIHbv24MWmeRgasZH58o', name: 'Will', vibe: 'Relaxed Optimist' },
];

export const DEFAULT_VOICE_ID = 'TX3LPaxmHKxFdv7VOQHJ'; // Liam (live-verified on Turbo 2.5 and v4, 2026-12-07)

export type SpeakingMood = 'cheerful' | 'calm' | 'excited' | 'storyteller';

export type VideoAspectId = '16:9' | '9:16' | '1:1';

export interface MouthShape {
  mouthOpen: number;
  mouthWide: number;
  tongueLift: number;
  energy: number;
}

export interface VideoAspectSpec {
  id: VideoAspectId;
  label: string;
  width: number;
  height: number;
}

export const VIDEO_ASPECTS: Record<VideoAspectId, VideoAspectSpec> = {
  '16:9': { id: '16:9', label: '16:9 Landscape', width: 1280, height: 720 },
  '9:16': { id: '9:16', label: '9:16 Vertical', width: 720, height: 1280 },
  '1:1': { id: '1:1', label: '1:1 Square', width: 960, height: 960 },
};

export interface FrameCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, val));
}

/**
 * Validates and sanitizes user script text for talking video generation.
 */
export function validateTalkingScript(raw: string, maxLen = 600): {
  valid: boolean;
  text: string;
  error?: string;
} {
  if (typeof raw !== 'string') {
    return { valid: false, text: '', error: 'Please enter a script for Mochi-Puff to speak.' };
  }
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { valid: false, text: '', error: 'Please enter a script for Mochi-Puff to speak.' };
  }
  if (trimmed.length > maxLen) {
    return {
      valid: false,
      text: trimmed.slice(0, maxLen),
      error: `Script must be ${maxLen} characters or fewer.`,
    };
  }
  return { valid: true, text: trimmed };
}

/**
 * Computes real-time mouth openness, width, and tongue elevation from time-domain audio samples.
 * Uses RMS amplitude for jaw opening and zero-crossing rate as a consonant/vowel brightness proxy
 * so "eeee"/"ssss" widen the mouth while "oooo"/"aaaa" open vertically.
 */
export function computeMouthShapeFromSamples(
  samples: ArrayLike<number>,
  prevOpen: number,
  prevWide: number,
  dt: number
): MouthShape {
  const len = samples?.length || 0;
  if (len === 0) {
    const decay = Math.exp(-Math.max(0.001, dt) * 18);
    return {
      mouthOpen: clamp01(prevOpen * decay),
      mouthWide: clamp01(prevWide * decay),
      tongueLift: 0,
      energy: 0,
    };
  }

  let sumSq = 0;
  let zeroCrossings = 0;
  let prevSign = samples[0] >= 0;

  for (let i = 0; i < len; i++) {
    const s = Number(samples[i]) || 0;
    sumSq += s * s;
    const sign = s >= 0;
    if (i > 0 && sign !== prevSign) {
      zeroCrossings++;
    }
    prevSign = sign;
  }

  const rms = Math.sqrt(sumSq / len);
  const zcr = len > 1 ? zeroCrossings / (len - 1) : 0;

  // Noise gate so room hum/silence keeps the mouth cleanly closed
  const gated = Math.max(0, rms - 0.015);
  const targetEnergy = clamp01(gated * 5.8);

  // Higher zero-crossing rate -> wider smile/viseme ("ee", "ss"); lower ZCR -> rounder open vowel ("ah", "oh")
  const brightness = clamp01((zcr - 0.04) * 3.8);
  const targetOpen = targetEnergy > 0.02
    ? clamp01(targetEnergy * (1.08 - 0.35 * brightness))
    : 0;
  const targetWide = targetEnergy > 0.02
    ? clamp01(0.2 + targetEnergy * (0.45 + 0.55 * brightness))
    : 0;

  const safeDt = Math.min(Math.max(dt, 0.001), 0.05);
  const openRate = targetOpen > prevOpen ? 28.0 : 16.0;
  const wideRate = targetWide > prevWide ? 22.0 : 12.0;

  const mouthOpen = prevOpen + (targetOpen - prevOpen) * Math.min(1, safeDt * openRate);
  const mouthWide = prevWide + (targetWide - prevWide) * Math.min(1, safeDt * wideRate);
  const tongueLift = clamp01(mouthOpen * 0.85 * (1.0 - brightness * 0.4));

  return {
    mouthOpen: clamp01(mouthOpen < 0.008 && targetOpen === 0 ? 0 : mouthOpen),
    mouthWide: clamp01(mouthWide < 0.008 && targetWide === 0 ? 0 : mouthWide),
    tongueLift,
    energy: targetEnergy,
  };
}

/**
 * Splits Thai or English script text into readable subtitle chunks and returns the active chunk for currentTime.
 */
export function splitScriptIntoSubtitles(text: string, maxCharsPerLine = 34): string[] {
  const clean = (text || '').trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  // Split first by natural sentence punctuation
  const roughParts = clean
    .split(/(?<=[.!?。！？\n])|\s+(?=[—-])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const part of roughParts) {
    if (part.length <= maxCharsPerLine) {
      chunks.push(part);
      continue;
    }
    // If spaces exist (English or spaced Thai), split on spaces; otherwise slice smoothly
    const words = part.split(' ');
    if (words.length > 1) {
      let current = '';
      for (const word of words) {
        if (!current) {
          current = word;
        } else if (current.length + 1 + word.length <= maxCharsPerLine) {
          current += ' ' + word;
        } else {
          chunks.push(current);
          current = word;
        }
      }
      if (current) chunks.push(current);
    } else {
      for (let i = 0; i < part.length; i += maxCharsPerLine) {
        chunks.push(part.slice(i, i + maxCharsPerLine));
      }
    }
  }
  return chunks;
}

export function getSubtitleForTime(
  text: string,
  currentTime: number,
  totalDuration: number
): string {
  const chunks = splitScriptIntoSubtitles(text);
  if (chunks.length === 0) return '';
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) {
    return chunks[0];
  }
  const progress = clamp01(currentTime / totalDuration);
  // Weight chunk timing by character length so longer phrases stay on screen proportionally longer
  const totalChars = chunks.reduce((acc, c) => acc + Math.max(4, c.length), 0);
  let elapsedChars = progress * totalChars;
  for (let i = 0; i < chunks.length; i++) {
    const weight = Math.max(4, chunks[i].length);
    if (elapsedChars <= weight || i === chunks.length - 1) {
      return chunks[i];
    }
    elapsedChars -= weight;
  }
  return chunks[chunks.length - 1];
}

/**
 * Computes a centered aspect-preserving "cover" source rectangle from a source viewport (srcW x srcH)
 * into a target video frame (dstW x dstH) so 16:9, 9:16, and 1:1 recordings never stretch Mochi-Puff.
 */
export function computeVideoFrameRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): FrameCropRect {
  const safeSrcW = Math.max(1, srcW);
  const safeSrcH = Math.max(1, srcH);
  const safeDstW = Math.max(1, dstW);
  const safeDstH = Math.max(1, dstH);

  const srcAspect = safeSrcW / safeSrcH;
  const dstAspect = safeDstW / safeDstH;

  if (srcAspect > dstAspect) {
    // Source is wider than target: crop left/right equally
    const sw = safeSrcH * dstAspect;
    const sx = (safeSrcW - sw) * 0.5;
    return { sx, sy: 0, sw, sh: safeSrcH };
  } else {
    // Source is taller than target: crop top/bottom equally
    const sh = safeSrcW / dstAspect;
    const sy = (safeSrcH - sh) * 0.5;
    return { sx: 0, sy, sw: safeSrcW, sh };
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeMouthShapeFromSamples,
  computeVideoFrameRect,
  getSubtitleForTime,
  splitScriptIntoSubtitles,
  validateTalkingScript,
} from './lipSync';

test('validateTalkingScript rejects empty input and trims valid scripts', () => {
  assert.equal(validateTalkingScript('').valid, false);
  assert.equal(validateTalkingScript('   \n\t  ').valid, false);

  const ok = validateTalkingScript('  สวัสดีครับ   โมจิพัฟมาแล้ว!  ');
  assert.equal(ok.valid, true);
  assert.equal(ok.text, 'สวัสดีครับ โมจิพัฟมาแล้ว!');

  const tooLong = validateTalkingScript('a'.repeat(605), 600);
  assert.equal(tooLong.valid, false);
});

test('computeMouthShapeFromSamples closes mouth on silence and opens on speech energy', () => {
  const silentSamples = new Float32Array(128).fill(0);
  const silent = computeMouthShapeFromSamples(silentSamples, 0.5, 0.4, 0.016);
  assert.ok(silent.mouthOpen < 0.5, 'mouthOpen should decay on silence');
  assert.equal(silent.energy, 0);

  // Low-frequency vowel-like sine wave -> higher vertical mouth opening
  const vowelSamples = new Float32Array(256);
  for (let i = 0; i < vowelSamples.length; i++) {
    vowelSamples[i] = Math.sin((i / vowelSamples.length) * Math.PI * 8) * 0.35;
  }
  const vowel = computeMouthShapeFromSamples(vowelSamples, 0, 0, 0.03);
  assert.ok(vowel.mouthOpen > 0.2, `expected mouthOpen > 0.2, got ${vowel.mouthOpen}`);
  assert.ok(vowel.mouthOpen <= 1 && vowel.mouthWide <= 1);

  // High-frequency fricative/sibilant wave -> relatively wider mouth shape
  const sibilantSamples = new Float32Array(256);
  for (let i = 0; i < sibilantSamples.length; i++) {
    sibilantSamples[i] = Math.sin(i * 1.1) * 0.35;
  }
  const sibilant = computeMouthShapeFromSamples(sibilantSamples, 0, 0, 0.03);
  assert.ok(sibilant.mouthWide > vowel.mouthWide, 'high ZCR audio should widen mouth');
});

test('splitScriptIntoSubtitles and getSubtitleForTime track Thai and English speech progress', () => {
  const script = 'สวัสดีครับทุกคน! วันนี้โมจิพัฟจะมาเล่าเรื่องสนุกๆ ให้ฟังนะครับ';
  const chunks = splitScriptIntoSubtitles(script, 30);
  assert.ok(chunks.length >= 2);
  assert.equal(getSubtitleForTime(script, 0.0, 5.0), chunks[0]);
  assert.equal(getSubtitleForTime(script, 4.9, 5.0), chunks[chunks.length - 1]);
  assert.equal(getSubtitleForTime('', 1.0, 5.0), '');
});

test('computeVideoFrameRect preserves target aspect ratio without stretching', () => {
  // Desktop 1440x900 (1.6) cropped to 9:16 vertical (0.5625)
  const vertical = computeVideoFrameRect(1440, 900, 720, 1280);
  assert.equal(vertical.sh, 900);
  assert.ok(Math.abs(vertical.sw / vertical.sh - 720 / 1280) < 1e-4);
  assert.ok(Math.abs(vertical.sx - (1440 - vertical.sw) / 2) < 1e-4);

  // Mobile 390x844 cropped to 16:9 landscape
  const landscape = computeVideoFrameRect(390, 844, 1280, 720);
  assert.equal(landscape.sw, 390);
  assert.ok(Math.abs(landscape.sw / landscape.sh - 1280 / 720) < 1e-4);
});

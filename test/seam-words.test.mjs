import './helpers/neutral-profile.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { belowSpeech, seamWords, wordKey } from '../src/seam-words.mjs';

const US = 1e6;
/** Face clips [sourceStart, sourceEnd] laid end to end on the principal track. */
function edit(...windows) {
  let at = 0;
  const segments = windows.map(([a, b], i) => {
    const s = { id: `S${i}`, material_id: 'F', volume: 1, speed: 1, clip: { alpha: 1, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
      source_timerange: { start: a * US, duration: (b - a) * US }, target_timerange: { start: at, duration: (b - a) * US }, extra_material_refs: [] };
    at += (b - a) * US;
    return s;
  });
  return { duration: at, materials: { videos: [{ id: 'F', type: 'video', path: '/v/face.mp4', duration: 100 * US }] }, tracks: [{ type: 'video', segments }] };
}
/** Speech at -18 dB with quiet (-60 dB) inside the given source spans. */
const sound = (...quiet) => (file, from, to) => {
  const start = Math.max(0, from), db = [];
  for (let t = start; t < to - 1e-6; t += 0.01) db.push(quiet.some(([a, b]) => t >= a - 1e-6 && t < b - 1e-6) ? -60 : -18);
  return { start, db };
};
const words = () => [];

test('a cut through a sound is named with its side; a cut in a quiet frame is clean', () => {
  const doc = edit([1, 4], [6, 9]);
  assert.deepEqual(seamWords(doc, { levelsFor: sound([3.95, 4.05], [5.9, 6.05]), wordsFor: words }).clipped, []);
  assert.deepEqual(seamWords(doc, { levelsFor: sound([3.95, 4.05]), wordsFor: words }).clipped, [{ t: 3, side: 'in', below: 0 }]);
  assert.deepEqual(seamWords(doc, { levelsFor: sound([5.9, 6.05]), wordsFor: words }).clipped, [{ t: 3, side: 'out', below: 0 }]);
});

test('speech right up to the cut, with quiet after it, is a tight clean cut', () => {
  assert.deepEqual(seamWords(edit([1, 4], [6, 9]), { levelsFor: sound([4, 4.3], [5.7, 6]), wordsFor: words }).clipped, []);
});

test('a clip split in place is not a cut, and the media edge is not a clipped word', () => {
  assert.equal(seamWords(edit([1, 4], [4, 9]), { levelsFor: sound(), wordsFor: words }).seams, 0);
  assert.equal(belowSpeech({ start: 0, db: [-18, -18, -18] }, 0, { side: 'in' }), Infinity);
});

test('the same word on both sides from two takes is a repeat; one utterance over a trimmed pause is not', () => {
  const quiet = sound([3.9, 4.1], [5.9, 6.1]);
  const list = [{ word: 'قبل', start: 3, end: 3.4 }, { word: ' هون', start: 3.5, end: 3.9 }, { word: 'وهون,', start: 6.1, end: 6.5 }, { word: 'مثلا', start: 6.5, end: 7 }];
  assert.deepEqual(seamWords(edit([1, 4], [6, 9]), { levelsFor: quiet, wordsFor: () => list }).repeated, [{ t: 3, word: 'وهون,' }]);
  const stretched = [{ word: 'هون', start: 3.5, end: 4.6 }];
  assert.deepEqual(seamWords(edit([1, 4.1], [4.0, 6]), { levelsFor: quiet, wordsFor: () => stretched }).repeated, []);
  assert.equal(wordKey({ word: 'ومن' }), 'ومن', 'a short word keeps its first letter');
});

test('sound or words that cannot be read are named, never passed', () => {
  const r = seamWords(edit([1, 4], [6, 9]), { levelsFor: () => null, wordsFor: () => null });
  assert.deepEqual([r.unchecked, r.noWords], [['face.mp4'], ['face.mp4']]);
});

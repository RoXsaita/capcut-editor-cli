import './helpers/neutral-profile.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { belowSpeech, lastVoice, seamWords, wordKey } from '../src/seam-words.mjs';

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

test('room noise is no speech: a cut through it clips no word', () => {
  const room = (file, from, to) => ({ start: from, db: Array.from({ length: Math.round((to - from) * 100) }, () => -62) });
  assert.deepEqual(seamWords(edit([1, 4], [6, 9]), { levelsFor: room, wordsFor: words }).clipped, []);
  assert.equal(lastVoice(edit([1, 4]), { levelsFor: room }).clipped, false);
});

test('lastVoice reads the end of the last voice clip in its own file', () => {
  const doc = edit([1, 4], [6, 9]);
  assert.deepEqual(lastVoice(doc, { levelsFor: sound([8.9, 9.2]) }), { end: 6, clipped: false, open: false });
  assert.deepEqual(lastVoice(doc, { levelsFor: sound() }), { end: 6, clipped: true, open: false });
  assert.deepEqual(lastVoice(doc, { levelsFor: sound([9, 9.2]) }), { end: 6, clipped: false, open: false }, 'quiet right after the cut');
  const stops = (file, from, to) => sound()(file, from, Math.min(to, 9));
  assert.deepEqual(lastVoice(doc, { levelsFor: stops }), { end: 6, clipped: false, open: true }, 'the file stops there, still loud');
  // `build` fills a line with silence up to its last frame: the voice ends before that, loud or not.
  const filled = (from, ...quiet) => (file, a, b) => {
    const levels = stops(file, a, b);
    return { ...levels, db: levels.db.map((v, i) => { const t = levels.start + i / 100; return t > from - 1e-6 ? -100 : quiet.some(([x, y]) => t > x - 1e-6 && t < y - 1e-6) ? -60 : v; }) };
  };
  assert.deepEqual([filled(8.97), filled(8.96), filled(8.97, [8.95, 8.97]), filled(8.94)].map(levelsFor => lastVoice(doc, { levelsFor }).open), [true, true, false, false]);
  assert.deepEqual(lastVoice(doc, { levelsFor: () => null }), { end: 6, clipped: null, open: false });
  assert.equal(lastVoice(doc, { stop: 3, levelsFor: sound() }).end, 3, 'a clip that starts at the ender is not the voice');
  assert.equal(lastVoice({ materials: {}, tracks: [] }), null);
});

// 25 Dec 2026: a whoosh without a label ran over the ender; its quiet end stood in for the last word, which was cut.
test('a sound effect that ends after the voice is not the last word', () => {
  const doc = edit([1, 4], [6, 9]), files = [];
  const whoosh = { id: 'W', material_id: 'W', desc: 'whoosh', volume: 1, source_timerange: { start: 0, duration: 1.1 * US }, target_timerange: { start: 5.6 * US, duration: 1.1 * US } };
  doc.materials.audios = [{ id: 'W', type: 'extract_music', path: '/v/whoosh.wav' }];
  doc.tracks.push({ type: 'audio', name: 'audio 3', segments: [whoosh] });
  assert.deepEqual(lastVoice(doc, { levelsFor: (file, a, b) => { files.push(file); return sound()(file, a, b); } }), { end: 6, clipped: true, open: false });
  assert.ok(!files.includes('/v/whoosh.wav'));
});

// 25 Dec 2026: one voice file a line, the last one 2 s long. It counted as an effect, so the line before it was judged.
test('a short last line is still the voice, unless its label, its file or the library of CapCut calls it an effect', () => {
  const doc = edit([1, 4]), line = (id, start, seconds) => ({ id, material_id: id, desc: '', volume: 1, source_timerange: { start: 0, duration: seconds * US }, target_timerange: { start: start * US, duration: seconds * US } });
  doc.tracks[0].segments[0].volume = 0;
  const [first, last] = [line('A', 0, 4), line('B', 4, 2)];
  doc.tracks.push({ type: 'audio', name: '', segments: [first, last] });
  const judged = (desc, more) => {
    last.desc = desc;
    doc.materials.audios = [{ id: 'A', type: 'sound', path: '/v/line-1.wav' }, { id: 'B', type: 'sound', effect_id: '', path: '/v/line-2.wav', ...more }];
    return lastVoice(doc, { levelsFor: sound() });
  };
  assert.deepEqual(judged(''), { end: 6, clipped: true, open: false });
  assert.equal(judged('', { path: '/v/popular-tricks.wav', name: 'hitting the limit' }).end, 6, 'a word that only begins like the name of an effect');
  for (const [desc, more] of [['whoosh'], ['', { path: '/v/fast_whoosh_0.27s.wav' }], ['', { name: 'Woosh' }], ['', { effect_id: '6817', name: 'It looks like a light bulb' }]]) {
    assert.equal(judged(desc, more).end, 4, JSON.stringify([desc, more]));
  }
  Object.assign(last, line('B', 4, 5));
  assert.deepEqual([judged('').end, judged('callout').end], [9, 4], 'a label that says effect counts for a long sound too');
});

test('a Voice track is the voice: not the muted face clips, not a song that runs longer', () => {
  const doc = edit([1, 4], [6, 9]);
  for (const s of doc.tracks[0].segments) s.volume = 0;
  const clip = (id, start, seconds, desc) => ({ id, material_id: id, desc, volume: 1, source_timerange: { start: 0, duration: seconds * US }, target_timerange: { start: start * US, duration: seconds * US } });
  doc.materials.audios = [{ id: 'V', type: 'sound', path: '/v/line.wav' }, { id: 'M', type: 'sound', path: '/v/song.wav' }];
  doc.tracks.push({ type: 'audio', name: 'Song', segments: [clip('M', 0, 6, 'a song by the agents')] },
    { type: 'audio', name: 'Voice', segments: [clip('V', 1, 4, 'sfx:file:line.wav')] });
  const files = [];
  assert.equal(lastVoice(doc, { levelsFor: (file, a, b) => { files.push(file); return sound()(file, a, b); } }).end, 5);
  assert.deepEqual(files, ['/v/line.wav']);
});

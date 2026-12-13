/**
 * Words damaged at an A-roll cut, read from the sound the clips play rather than from Whisper's
 * word edges (those are filled to touch each other, so nearly every clean cut looks mid-word).
 *
 *  - clipped: the 30 ms on BOTH sides of a cut point in the source are near speech level, so the
 *    cut runs through a word. One loud side alone is a clean cut right before or after a word.
 *  - repeated: the last word of one clip is said again as the first word of the next, from another
 *    place in the source: a retake left in.
 *
 * Calibrated on about 170 real cuts (Dec 2026). It finds a word cut open (within 22 dB of the speech
 * around it) and a doubled word. It does not find a cut inside a soft breath or a quiet lead-in,
 * a false start said in full, or a missing sentence: those still need ears.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveMediaPath } from './core.mjs';
import { principalTrack } from './polish.mjs';
import { isLayoutPlateDesc } from './repair.mjs';
import { loadWords } from './anchors.mjs';
import { findIndexForMaterial, shiftWords } from './video-index.mjs';

export const CLIPPED_WITHIN_DB = 22;
const BIN_S = 0.01, EDGE_BINS = 3, CONTEXT_S = 2, RATE = 16000;
const S = us => (us || 0) / 1e6;
const r2 = n => Math.round(n * 100) / 100;

/** RMS dBFS per 10 ms of `file` in [from, to), or null when it cannot be read. */
export function readLevels(file, from, to) {
  const start = Math.max(0, from);
  const run = spawnSync('ffmpeg', ['-v', 'error', '-ss', start.toFixed(4), '-t', (to - start).toFixed(4), '-i', file,
    '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { maxBuffer: 1 << 24, timeout: 20000 });
  if (run.error || run.status !== 0 || !run.stdout?.length) return null;
  const size = RATE * BIN_S, db = [];
  for (let i = 0; (i + size) * 2 <= run.stdout.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += (run.stdout.readInt16LE(j * 2) / 32768) ** 2;
    db.push(10 * Math.log10(sum / size + 1e-10));
  }
  return { start, db };
}

/** How far the quieter side of source time `at` sits below the speech in `levels` (0 = at speech level). */
export function belowSpeech(levels, at, { side }) {
  const cut = Math.round((at - levels.start) / BIN_S);
  const before = levels.db.slice(Math.max(0, cut - EDGE_BINS), cut), after = levels.db.slice(cut, cut + EDGE_BINS);
  if (!before.length || !after.length) return Infinity;      // the media starts or ends here
  const speech = (side === 'out' ? levels.db.slice(0, cut) : levels.db.slice(cut)).sort((a, b) => a - b);
  return speech[Math.floor(speech.length * 0.9)] - Math.min(Math.max(...before), Math.max(...after));
}

/** Letters only, spelling variants folded, the joined Arabic "and" dropped: «وهون» repeats «هون». */
export function wordKey(word) {
  const key = String(word?.word ?? word?.text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
  return key.length > 3 ? key.replace(/^و/, '') : key;
}

function repeatedWord(outWords, inWords, a, b, sameMedia) {
  const middle = w => (Number(w.start) + Number(w.end ?? w.start)) / 2;
  const last = (outWords || []).filter(w => middle(w) >= a.from && middle(w) < a.to).at(-1);
  const first = (inWords || []).find(w => middle(w) >= b.from && middle(w) < b.to);
  if (!last || !first || !wordKey(last) || wordKey(last) !== wordKey(first)) return null;
  // One long word over a trimmed pause is the same utterance on both sides, not a repeat.
  if (sameMedia && Math.abs(last.start - first.start) < 0.05) return null;
  return String(first.word ?? first.text).trim();
}

/** { seams, clipped: [{t, side, below}], repeated: [{t, word}], unchecked: [file], noWords: [file] } */
export function seamWords(doc, { projectDir = null, levelsFor = readLevels, wordsFor = null } = {}) {
  const out = { seams: 0, clipped: [], repeated: [], unchecked: [], noWords: [] };
  let principal;
  try { principal = principalTrack(doc); } catch { return out; }
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const unchecked = new Set(), noWords = new Set(), words = new Map();
  const transcript = material => {
    if (!words.has(material.id)) {
      let list = null;
      try {
        if (wordsFor) list = wordsFor(material);
        else {
          const hit = findIndexForMaterial(material, projectDir, 'whisper');
          if (hit.file) list = shiftWords(loadWords(hit.file), Number(hit.offset) || 0);
        }
      } catch { list = null; }
      words.set(material.id, list);
    }
    return words.get(material.id);
  };
  const clips = (principal.track.segments || [])
    .filter(s => s.target_timerange && s.source_timerange && (s.volume ?? 1) > 0 && !isLayoutPlateDesc(s.desc)
      && videos.has(s.material_id) && videos.get(s.material_id).type !== 'photo')
    .sort((a, b) => a.target_timerange.start - b.target_timerange.start)
    .map(s => {
      const material = videos.get(s.material_id);
      return { material, file: resolveMediaPath(material.path, projectDir) || material.path || '',
        t: S(s.target_timerange.start), from: S(s.source_timerange.start),
        to: S(s.source_timerange.start + s.source_timerange.duration) };
    });
  for (let i = 1; i < clips.length; i++) {
    const a = clips[i - 1], b = clips[i];
    const sameMedia = path.basename(a.file) === path.basename(b.file);
    if (sameMedia && Math.abs(b.from - a.to) < 0.05) continue;   // split in place: not a cut
    out.seams++;
    const la = levelsFor(a.file, a.to - CONTEXT_S, a.to + 0.1), lb = levelsFor(b.file, b.from - 0.1, b.from + CONTEXT_S);
    if (!la) unchecked.add(path.basename(a.file));
    if (!lb) unchecked.add(path.basename(b.file));
    const below = la && lb ? { out: belowSpeech(la, a.to, { side: 'out' }), in: belowSpeech(lb, b.from, { side: 'in' }) } : {};
    for (const side of ['out', 'in']) {
      if (below[side] < CLIPPED_WITHIN_DB) out.clipped.push({ t: r2(b.t), side, below: Math.round(below[side]) });
    }
    const wa = transcript(a.material), wb = transcript(b.material);
    if (!wa) noWords.add(path.basename(a.file));
    if (!wb && !/end(?:ing|er|card)/i.test(path.basename(b.file))) noWords.add(path.basename(b.file));   // the ender says nothing new
    const word = repeatedWord(wa, wb, a, b, sameMedia);
    if (word) out.repeated.push({ t: r2(b.t), word });
  }
  return { ...out, unchecked: [...unchecked], noWords: [...noWords] };
}

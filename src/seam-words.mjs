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
import { allSegments, resolveMediaPath } from './core.mjs';
import { classifyLoudnessRole, isKnownEffect, isSoundEffect } from './loudness.mjs';
import { principalTrack } from './polish.mjs';
import { isLayoutPlateDesc } from './repair.mjs';
import { loadWords } from './anchors.mjs';
import { findIndexForMaterial, shiftWords } from './video-index.mjs';

export const CLIPPED_WITHIN_DB = 22;
// The loud parts of real speech sit at -34 dB or more, room noise at -59 or less (221 projects, Dec 2026).
const NO_SPEECH_DB = -45;
const BIN_S = 0.01, EDGE_BINS = 3, CONTEXT_S = 2, RATE = 16000;
/** A step without any sound, and how many of them one frame holds. */
const NOTHING_DB = -95, FRAME_BINS = 4;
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

/** The level of the speech in these steps, or null when they hold none. */
function speechLevel(db) {
  const level = [...db].sort((a, b) => a - b)[Math.floor(db.length * 0.9)];
  return level >= NO_SPEECH_DB ? level : null;
}

/** How far the quieter side of source time `at` sits below the speech in `levels` (0 = at speech level, Infinity = no speech cut here). */
export function belowSpeech(levels, at, { side }) {
  const cut = Math.round((at - levels.start) / BIN_S);
  const before = levels.db.slice(Math.max(0, cut - EDGE_BINS), cut), after = levels.db.slice(cut, cut + EDGE_BINS);
  if (!before.length || !after.length) return Infinity;      // the media starts or ends here
  const speech = speechLevel(side === 'out' ? levels.db.slice(0, cut) : levels.db.slice(cut));
  return speech == null ? Infinity : speech - Math.min(Math.max(...before), Math.max(...after));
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

/**
 * The last voice clip that starts before `stop`, or null without one: { end, clipped, open }. `end` is its end on
 * the timeline. `clipped`: the cut runs through a word. `open`: the file itself stops while the voice is loud.
 * Read from the clip's own file, because music under the end of the mix sounds like a word cut open.
 * An effect is not the voice, but a short sound that nobody calls one can be a line of it.
 * `clipped` is null when the file cannot be read.
 */
export function lastVoice(doc, { projectDir = null, stop = Infinity, levelsFor = readLevels } = {}) {
  const media = new Map([...(doc.materials?.audios || []), ...(doc.materials?.videos || [])].map(m => [m.id, m]));
  const endOf = s => S(s.target_timerange.start + s.target_timerange.duration);
  const last = allSegments(doc).filter(({ track, segment: s }) => media.get(s.material_id)?.path && s.source_timerange && s.target_timerange
    && (s.volume ?? 1) > 0 && S(s.target_timerange.start) < stop - 0.05 && classifyLoudnessRole(track, s, media.get(s.material_id)) === 'speech'
    && !(isSoundEffect(track, s) && isKnownEffect(s, media.get(s.material_id))))
    .map(({ segment }) => segment).sort((a, b) => endOf(a) - endOf(b)).at(-1);
  if (!last) return null;
  const { path: from } = media.get(last.material_id), cut = S(last.source_timerange.start + last.source_timerange.duration);
  const levels = levelsFor(resolveMediaPath(from, projectDir) || from, cut - CONTEXT_S, cut + 0.1);
  const heard = levels?.db.slice(0, Math.round((cut - levels.start) / BIN_S));
  if (!heard?.length) return { end: r2(endOf(last)), clipped: null, open: false };
  const speech = speechLevel(heard), fileStops = heard.length >= levels.db.length;
  // `build` fills the last frame of a line with silence (film.mjs, onWholeFrames). That silence says nothing about the word: look at the
  // 20 ms before it. More silence than one frame is the voice's own.
  const filled = heard.length - 1 - heard.findLastIndex(db => db > NOTHING_DB), ends = filled > 0 && filled <= FRAME_BINS;
  const edge = ends ? heard.slice(-filled - 2, -filled) : heard.slice(-EDGE_BINS);
  return { end: r2(endOf(last)), clipped: belowSpeech(levels, cut, { side: 'out' }) < CLIPPED_WITHIN_DB,
    open: fileStops && speech != null && speech - Math.max(...edge) < CLIPPED_WITHIN_DB };
}

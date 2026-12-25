/**
 * Sentence → moment matcher (F01).
 *
 * Every spoken sentence is scored against every screen-recording change moment, then
 * assigned globally by monotone dynamic programming. Weak or ambiguous matches stay on
 * the face (`flag` / `none`) — they are never placed wrong. "No B-roll" is a valid answer.
 *
 * Writes only through existing ops: `layout.screen` (and `clip.add`), `pace`, `punch`,
 * `ramp`. No new CapCut fields.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapcutError, applyOperations, expandHome, resolveMediaPath, seededId, shq } from './core.mjs';
import { matchOcrBoxes, loadClicks, shiftOffMotion, CLICK_LEAD } from './punch.mjs';
import { findResultMoment } from './ramp.mjs';
import { lintBroll, momentsFromSidecar, isBrollSegment } from './broll-lint.mjs';
import { peakUpscale, UPSCALE_REFUSE } from './crispness.mjs';
import { sourceToTimeline } from './signature.mjs';
import { loadTranscript } from './stress.mjs';
import { principalTrack } from './polish.mjs';
import { pythonForTool } from './python.mjs';
import { probeMedia } from './create.mjs';
import { splitScale } from './layouts.mjs';

const r3 = n => Math.round(n * 1000) / 1000;
const r4 = n => Math.round(n * 10000) / 10000;

export const DEFAULT_MIN_MARGIN = 0.15;
/** Skip (stay on face) beats a pairwise score at or below this. */
export const SKIP_SCORE = 0.22;
export const MIN_HOLD = 0.8;
export const ACTION_LEAD = CLICK_LEAD;

/** Ops `--apply` may emit. applyOperations already accepts each of these. */
export const MATCH_WRITER_OPS = Object.freeze([
  'clip.add', 'layout.screen', 'layout.broll', 'layout.apply', 'pace', 'punch', 'ramp',
]);

/** Same verb set find.py uses for action-vs-description queries. */
export const ACTION_VERBS = new Set([
  'click', 'tap', 'hit', 'press', 'open', 'run', 'type', 'select', 'submit',
  'drag', 'scroll', 'hover', 'focus', 'publish',
  // Levantine Arabic: press, press (colloquial), open, type, choose, download/drop.
  'اضغط', 'ضغطت', 'كبس', 'اكبس', 'كبست', 'افتح', 'فتحت', 'اكتب', 'كتبت', 'اختار', 'اختر', 'نزل',
]);

const RESULT_RE = /\b(result|appears?|shows?|showed|answer|done|output|lands?|settled|finished)\b/i;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'and', 'in', 'on', 'it', 'is', 'i', 'you', 'we', 'that',
  'this', 'my', 'me', 'for', 'with', 'at', 'as', 'be', 'was', 'are', 'or', 'but', 'so',
  'then', 'just', 'like', 'really', 'um', 'uh', 'there', 'here', 'now', 'can', 'will',
  'would', 'from', 'by', 'about', 'into', 'over', 'up', 'out', 'if', 'do', 'did', 'have',
  'has', 'had', 'not', 'no', 'yes', 'ok', 'okay', 'gonna', 'going', 'let', 'lets', 'i\'m',
  'he', 'she', 'they', 'them', 'his', 'her', 'our', 'your', 'what', 'when', 'where', 'who',
  'how', 'why', 'look', 'see', 'watch', 'right', 'left', 'one', 'two',
  // Levantine fillers, particles and prepositions: he talks in Arabic, the screen is English,
  // and none of these name an element. زر (button) stays: it is a noun the screen can show.
  'يعني', 'هلق', 'هلأ', 'هلا', 'هيك', 'شي', 'كتير', 'بس', 'منيح', 'يلا', 'خلص', 'طيب',
  'انو', 'إنو', 'انه', 'إنه', 'اللي', 'هاد', 'هادا', 'هاي', 'هون', 'هونيك', 'كمان', 'لسا',
  'لأنو', 'لانو', 'على', 'من', 'في', 'عن', 'مع', 'إلى', 'الى', 'لل', 'انا', 'أنا', 'انت',
  'إنت', 'احنا', 'نحنا', 'هو', 'هي', 'هم', 'كيف', 'شو', 'ليش', 'وين', 'متل', 'مثل', 'تمام',
]);

const REGION_WEIGHT = Object.freeze({
  canvas: 1.0,
  toolbar: 0.9,
  chat: 0.18,
  unknown: 0.45,
});

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(token => token.length > 1 && !STOPWORDS.has(token));
}

export function sentenceKind(text) {
  const tokens = tokenize(text);
  if (tokens.some(token => ACTION_VERBS.has(token))) return 'action';
  if (RESULT_RE.test(String(text || ''))) return 'result';
  return 'show';
}

/**
 * Group Whisper words into sentences on terminal punctuation or a ≥0.8s pause.
 * `start`/`end` are source seconds (the transcript clock).
 */
export function sentencesFromWords(words) {
  const items = (words || []).map(word => ({
    text: String(word.word || word.text || '').trim(),
    start: Number(word.start),
    end: Number(word.end),
  })).filter(word => word.text && Number.isFinite(word.start) && Number.isFinite(word.end));
  const sentences = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    sentences.push({
      id: `s${sentences.length}`,
      text: current.map(word => word.text).join(' ').replace(/\s+/g, ' '),
      words: current,
      start: current[0].start,
      end: current.at(-1).end,
    });
    current = [];
  };
  for (let i = 0; i < items.length; i++) {
    current.push(items[i]);
    const next = items[i + 1];
    const punct = /[.!?؟…]+$/.test(items[i].text);
    const gap = next ? next.start - items[i].end : Infinity;
    if (punct || gap > 0.8 || !next) flush();
  }
  return sentences;
}

export function wordsFromTranscript(transcript) {
  if (Array.isArray(transcript)) return transcript;
  const words = [];
  for (const segment of transcript?.segments || []) {
    for (const word of segment.words || []) words.push(word);
    if (!(segment.words || []).length && segment.text) {
      words.push({ word: segment.text, start: Number(segment.start), end: Number(segment.end) });
    }
  }
  return words;
}

/**
 * Map a source-timed sentence onto the recut timeline. Words the cut dropped map to
 * null and the sentence stays on the face (`dropped: true`).
 */
export function timelineSentence(sentence, mapper) {
  if (typeof mapper !== 'function') {
    return {
      ...sentence,
      dropped: false,
      timelineStart: r3(sentence.start),
      timelineEnd: r3(sentence.end),
    };
  }
  const words = (sentence.words || []).map(word => {
    const timelineStart = mapper(word.start);
    const timelineEnd = mapper(word.end);
    return { ...word, timelineStart, timelineEnd };
  });
  const kept = words.filter(word => word.timelineStart != null && word.timelineEnd != null
    && Number.isFinite(word.timelineStart) && Number.isFinite(word.timelineEnd));
  if (!kept.length) {
    return {
      ...sentence, words, dropped: true, timelineStart: null, timelineEnd: null,
    };
  }
  return {
    ...sentence,
    words,
    dropped: false,
    timelineStart: r3(kept[0].timelineStart),
    timelineEnd: r3(Math.max(...kept.map(word => word.timelineEnd))),
  };
}

function regionWeight(box) {
  return REGION_WEIGHT[box?.region] ?? REGION_WEIGHT.unknown;
}

/**
 * Does an OCR box show this sentence token? Word by word, never raw substrings: the old
 * two-way `includes` let a 1–2 character box ("o", "In") hit every token that contains it.
 * A hit is an equal word, a shared prefix whose shorter side is ≥4 characters ("Publishing"
 * shows "publish"), or the whole box with spaces removed (≥4 characters) inside the token
 * ("Git Hub" shows "github"). A box word under 3 characters only ever matches by equality.
 */
export function boxHitsToken(box, token) {
  const text = String(box?.text || '').toLowerCase();
  if (!text || !token) return false;
  const words = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const word of words) {
    if (word === token) return true;
    if (word.length < 3) continue;
    const shorter = Math.min(word.length, token.length);
    if (shorter >= 4 && (word.startsWith(token) || token.startsWith(word))) return true;
  }
  if (words.some(word => word.length < 3)) return false;
  const compact = words.join('');
  return compact.length >= 4 && token.includes(compact);
}

/**
 * Text match: sentence tokens vs OCR, with canvas/toolbar weighted above chat so a
 * panel that *describes* "gold wave" loses to the canvas that *shows* it.
 */
export function textScore(sentence, boxes) {
  const tokens = tokenize(sentence?.text || sentence);
  if (!tokens.length) return { score: 0, hits: [], chatOnly: false };
  const list = boxes || [];
  const hits = [];
  let chatOnly = true;
  let sum = 0;
  for (const token of tokens) {
    let best = 0;
    let region = null;
    for (const box of list) {
      if (!boxHitsToken(box, token)) continue;
      const weight = regionWeight(box);
      if (weight > best) {
        best = weight;
        region = box.region || 'unknown';
      }
    }
    hits.push({ token, weight: r4(best), region });
    sum += best;
    if (best > 0 && region !== 'chat') chatOnly = false;
  }
  const any = hits.some(hit => hit.weight > 0);
  return { score: r4(sum / tokens.length), hits, chatOnly: any && chatOnly };
}

function clickNear(clicks, t, window = 0.5) {
  return (clicks || []).filter(click => Math.abs(Number(click.vt) - t) <= window);
}

export function momentKind(moment, moments, clicks = []) {
  if (clickNear(clicks, moment.start).length) return 'click';
  const lo = Math.max(0, Number(moment.start) - 8);
  const hi = Number(moment.end) + 1;
  const result = findResultMoment(moments, lo, hi);
  if (result && Math.abs(result.start - moment.start) < 0.05) return 'result';
  return 'change';
}

/**
 * Action sentences prefer click moments; result nouns prefer a settled change after a
 * quiet stretch (`findResultMoment`). A type mismatch is a small penalty, not a veto.
 */
export function typeScore(sentence, moment, { moments = [], clicks = [] } = {}) {
  const kind = sentenceKind(sentence?.text || sentence);
  const mKind = moment.kind || momentKind(moment, moments, clicks);
  if (kind === 'action' && mKind === 'click') return { score: 1, kind, momentKind: mKind };
  if (kind === 'result' && mKind === 'result') return { score: 1, kind, momentKind: mKind };
  if (kind === 'show' && (mKind === 'change' || mKind === 'result')) {
    return { score: 0.7, kind, momentKind: mKind };
  }
  if (kind === 'action' && mKind !== 'click') return { score: 0.25, kind, momentKind: mKind };
  if (kind === 'result' && mKind === 'click') return { score: 0.2, kind, momentKind: mKind };
  return { score: 0.45, kind, momentKind: mKind };
}

export function scorePair(sentence, moment, { moments = [], clicks = [] } = {}) {
  const text = textScore(sentence, moment.boxes || []);
  const type = typeScore(sentence, moment, { moments, clicks });
  // Chat-only hits are "describes", not "shows": keep them below SKIP_SCORE unless type is perfect.
  const textValue = text.chatOnly ? Math.min(text.score, 0.16) : text.score;
  // Chat that only *describes* the thing stays below SKIP_SCORE so DP prefers no B-roll
  // (or a later canvas moment that actually shows it).
  const mixed = r4(0.72 * textValue + 0.28 * type.score);
  const total = text.chatOnly ? r4(Math.min(mixed, SKIP_SCORE - 0.04)) : mixed;
  return { text: text.score, textEffective: textValue, chatOnly: text.chatOnly, type: type.score, typeKind: type.kind, momentKind: type.momentKind, total, hits: text.hits };
}

/**
 * Monotone alignment of sentences × moments with skips. Jumping backwards and reusing a
 * moment are structurally impossible (we only advance). Skipping a sentence (no B-roll)
 * costs `skipScore` so a weak pair loses to "stay on the face".
 */
export function alignMonotone(sentences, moments, pairScores, { skipScore = SKIP_SCORE } = {}) {
  const n = sentences.length;
  const m = moments.length;
  const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
  const bt = Array.from({ length: n + 1 }, () => Array(m + 1).fill(null));
  for (let i = 1; i <= n; i++) {
    dp[i][0] = dp[i - 1][0] + skipScore;
    bt[i][0] = 'skipS';
  }
  for (let j = 1; j <= m; j++) {
    dp[0][j] = dp[0][j - 1];
    bt[0][j] = 'skipM';
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const skipS = dp[i - 1][j] + skipScore;
      const skipM = dp[i][j - 1];
      const match = dp[i - 1][j - 1] + Number(pairScores[i - 1][j - 1]?.total || 0);
      if (match >= skipS && match >= skipM) {
        dp[i][j] = match;
        bt[i][j] = 'match';
      } else if (skipS >= skipM) {
        dp[i][j] = skipS;
        bt[i][j] = 'skipS';
      } else {
        dp[i][j] = skipM;
        bt[i][j] = 'skipM';
      }
    }
  }
  const assignment = Array(n).fill(null);
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const step = bt[i][j];
    if (step === 'match') {
      assignment[i - 1] = j - 1;
      i -= 1;
      j -= 1;
    } else if (step === 'skipS') {
      assignment[i - 1] = null;
      i -= 1;
    } else if (step === 'skipM') {
      j -= 1;
    } else if (i > 0) {
      assignment[i - 1] = null;
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return { assignment, score: dp[n][m] };
}

function runnerUp(pairRow, chosenIndex) {
  let best = 0;
  let index = null;
  for (let j = 0; j < pairRow.length; j++) {
    if (j === chosenIndex) continue;
    const total = Number(pairRow[j]?.total || 0);
    if (total > best) {
      best = total;
      index = j;
    }
  }
  return { score: best, index };
}

function namedElement(sentence, moment) {
  const hits = matchOcrBoxes(moment.boxes || [], sentence.text);
  const shown = (hits.length ? hits : (moment.boxes || []))
    .filter(box => box.region === 'canvas' || box.region === 'toolbar')
    .sort((a, b) => regionWeight(b) - regionWeight(a));
  const tokens = tokenize(sentence.text).filter(token => !ACTION_VERBS.has(token));
  for (const box of shown) {
    const text = String(box.text || '').trim();
    if (tokens.some(token => boxHitsToken(box, token))) return text;
  }
  return shown[0]?.text || null;
}

function planSourceWindow(sentence, moment, { kind } = {}) {
  const lead = kind === 'action' ? ACTION_LEAD : 0.05;
  let srcIn = Math.max(0, Number(moment.start) - lead);
  const shifted = shiftOffMotion([moment], srcIn);
  // Do not slide *into* the burst: opening just before the change is the goal.
  // shiftOffMotion only fires when srcIn sits inside the run (e.g. a moment that
  // starts at 0, so lead cannot back up).
  if (shifted.shiftedFrom != null && srcIn >= Number(moment.start)) srcIn = shifted.t;
  const hold = Math.max(MIN_HOLD, (sentence.timelineEnd ?? sentence.end) - (sentence.timelineStart ?? sentence.start));
  const srcOut = srcIn + hold;
  return { srcIn: r3(srcIn), srcOut: r3(srcOut), onScreen: r3(hold) };
}

function syntheticSegment({ srcIn, srcOut, onScreen, timelineStart, scale = 1, zoomKeys = null }) {
  const US = s => Math.round(s * 1e6);
  return {
    id: 'match-probe',
    desc: 'layout:screen-recording',
    source_timerange: { start: US(srcIn), duration: US(Math.max(0.01, srcOut - srcIn)) },
    target_timerange: { start: US(timelineStart || 0), duration: US(onScreen) },
    clip: { scale: { x: scale, y: scale }, transform: { x: 0, y: 0 }, alpha: 1 },
    ...(zoomKeys ? { common_keyframes: zoomKeys } : {}),
  };
}

/**
 * Give each clip of a shot a segment id of its own, made from all that the shot says. The name of a shot
 * is no key: two lists can both have an `s0`, and a list by hand can have no names. A shot whose time
 * somebody changed gets another id, so its clip is another clip.
 */
function withIds(ops) {
  const key = JSON.stringify(ops, (name, value) => (/^(id|selector|desc)$/.test(name) ? undefined : value)), ids = new Map();
  for (const [i, op] of ops.entries()) if (op.media) ids.set(op.id ?? i, seededId(`${key}|${i}`, 'match'));
  return ops.map((op, i) => (op.media ? { ...op, id: ids.get(op.id ?? i) }
    : ids.has(op.selector?.id) ? { ...op, selector: { ...op.selector, id: ids.get(op.selector.id) } } : op));
}

/**
 * Build the concrete writer ops that realise a placed shot. A portrait window goes into the framed
 * card (`layout.screen`). A landscape recording fills the top third, on a lane of its own because the
 * card wants its lane for itself, and `layout auto` puts the face below it. pace and ramp ride on top
 * when the evidence supports them. A zoom does not: one that cannot stand refuses the whole list, so
 * `punchOn` only names the thing on the screen that the sentence is about.
 */
export function planShotOps(shot, {
  screen, width, height, mediaDuration, track = 'screen',
} = {}) {
  // A shot written by hand has no moment and no score: its recording, its place and its source window say enough.
  const media = shot.media || screen, { start: at, end } = shot.timeline || {}, src = shot.source?.in;
  const duration = shot.onScreen ?? r3(end - at);
  const out = shot.source?.out ?? r3(src + duration), srcDur = out - src;
  if (shot.decision !== 'place' || !media || ![at, duration, src, srcDur].every(Number.isFinite)) return [];
  const landscape = Number(width) > Number(height), id = 'clip';
  const clip = {
    id, media, at, duration, src, srcDur, track: landscape ? `${track}-wide` : track, localize: true, volume: 0, desc: `match:${shot.id}`,
    ...(width != null ? { width: Number(width) } : {}),
    ...(height != null ? { height: Number(height) } : {}),
    ...(mediaDuration != null ? { mediaDuration: Number(mediaDuration) } : {}),
  };
  const ops = landscape
    ? [{ op: 'clip.add', ...clip },
      { op: 'layout.broll', selector: { id }, row: shot.row ?? height / 2, scale: splitScale(width, height) }]
    : [{ op: 'layout.screen', contract: 'layout.screen.v1', ...clip, preset: 'screenRecording', frame: 'screen-frame' }];
  if (srcDur > duration * 1.5 + 0.05) {
    ops.push({
      op: 'pace',
      set: [{ at, cover: [src, out] }],
    });
  }
  if (Number.isFinite(shot.resultAt) && shot.resultAt > src + 1) {
    ops.push({
      op: 'ramp',
      at,
      speed: 20,
      resultAt: shot.resultAt,
      // match picked this out-point itself, not an editor's cut: a short 1× shot's result may
      // run on past it, by at most the shot's own length (ramp still stops at the material
      // end and the next shot from the same file).
      reachForward: duration,
    });
  }
  return withIds(ops);
}

function demoteReasons(shot, { moments, words, canvas, sourceDims } = {}) {
  const reasons = [];
  if (shot.decision !== 'place') return reasons;
  const lint = lintBroll([{
    id: shot.id,
    srcIn: shot.source.in,
    timelineOut: shot.timeline.end,
    onScreen: shot.onScreen,
  }], { moments: moments || [], words: words || [] });
  for (const finding of lint.findings) reasons.push(finding.code);
  if (sourceDims && canvas) {
    const measured = peakUpscale(
      syntheticSegment({
        srcIn: shot.source.in,
        srcOut: shot.source.out,
        onScreen: shot.onScreen,
        timelineStart: shot.timeline.start,
      }),
      sourceDims,
      canvas,
    );
    if (!measured.exempt && measured.factor != null && measured.factor > UPSCALE_REFUSE) {
      reasons.push('UPSCALE_REFUSE');
    }
  }
  return reasons;
}

/**
 * Align sentences to moments and emit a shot list. Tests inject `transcript`,
 * `moments`, `boxes`, `clicks`, and `mapper` so they never touch a real index.
 */
export function matchShots({
  transcript, words, moments = [], boxes, clicks = [],
  mapper, doc, minMargin = DEFAULT_MIN_MARGIN,
  screen, width, height, mediaDuration, canvas, sourceDims, track = 'screen',
} = {}) {
  const sourceWords = words || wordsFromTranscript(transcript);
  const mapped = sentencesFromWords(sourceWords)
    .map(sentence => timelineSentence(sentence, mapper || (doc ? sourceToTimeline(doc) : null)));
  const enrichedMoments = (moments || []).map((moment, index) => {
    const list = moment.boxes
      || (boxes && (boxes[moment.start] || boxes[String(moment.start)] || boxes[index]))
      || [];
    return {
      start: Number(moment.start),
      end: Number(moment.end ?? moment.start),
      peak: Number(moment.peak ?? moment.score ?? 0),
      boxes: list,
      kind: moment.kind,
      mask: moment.mask,
    };
  }).sort((a, b) => a.start - b.start);

  const live = mapped.filter(sentence => !sentence.dropped);
  const pairScores = live.map(sentence => enrichedMoments.map(moment => (
    scorePair(sentence, moment, { moments: enrichedMoments, clicks })
  )));
  const aligned = alignMonotone(live, enrichedMoments, pairScores, { skipScore: SKIP_SCORE });

  const shots = mapped.map(sentence => {
    if (sentence.dropped) {
      return {
        id: sentence.id,
        sentence: sentence.text,
        timeline: { start: null, end: null },
        source: null,
        moment: null,
        score: { text: 0, type: 0, total: 0, runnerUp: 0, margin: 0 },
        decision: 'none',
        reasons: ['dropped-words'],
        ops: [],
      };
    }
    const liveIndex = live.indexOf(sentence);
    const chosen = aligned.assignment[liveIndex];
    const row = pairScores[liveIndex] || [];
    const scored = chosen == null ? null : row[chosen];
    const runner = chosen == null ? { score: 0, index: null } : runnerUp(row, chosen);
    const margin = scored ? r4(scored.total - runner.score) : 0;
    const timeline = { start: sentence.timelineStart, end: sentence.timelineEnd };
    if (chosen == null || !scored || scored.total < SKIP_SCORE) {
      return {
        id: sentence.id,
        sentence: sentence.text,
        timeline,
        source: null,
        moment: null,
        score: { text: 0, type: 0, total: 0, runnerUp: r4(runner.score), margin: 0 },
        decision: 'none',
        reasons: ['no-broll'],
        ops: [],
      };
    }
    const moment = enrichedMoments[chosen];
    const window = planSourceWindow(sentence, moment, { kind: scored.typeKind });
    const result = findResultMoment(enrichedMoments, window.srcIn, window.srcOut);
    const shot = {
      id: sentence.id,
      sentence: sentence.text,
      timeline,
      source: { in: window.srcIn, out: window.srcOut },
      moment: { start: r3(moment.start), end: r3(moment.end), peak: r3(moment.peak), index: chosen },
      onScreen: window.onScreen,
      punchOn: namedElement(sentence, moment),
      resultAt: result ? r3(result.start) : null,
      score: {
        text: scored.text,
        type: scored.type,
        total: scored.total,
        runnerUp: r4(runner.score),
        margin,
        chatOnly: scored.chatOnly,
        typeKind: scored.typeKind,
        momentKind: scored.momentKind,
      },
      decision: 'place',
      reasons: [],
      ops: [],
    };
    if (margin < minMargin) {
      shot.decision = 'flag';
      shot.reasons = ['low-margin'];
      shot.ops = [];
      return shot;
    }
    const lint = demoteReasons(shot, { moments: enrichedMoments, words: live.flatMap(item => {
      if (item.timelineStart == null) return [];
      return [{ start: item.timelineStart, end: item.timelineEnd, word: item.text }];
    }), canvas, sourceDims });
    if (lint.length) {
      shot.decision = 'flag';
      shot.reasons = lint;
      shot.ops = [];
      return shot;
    }
    shot.ops = planShotOps(shot, { screen, width, height, mediaDuration, track });
    return shot;
  });

  clampToNext(shots, { screen, width, height, mediaDuration, track });

  const counts = { place: 0, flag: 0, none: 0 };
  for (const shot of shots) counts[shot.decision] += 1;
  return {
    screen, width, height, mediaDuration,
    minMargin: Number(minMargin),
    sentences: shots.length,
    moments: enrichedMoments.length,
    placed: counts.place,
    flagged: counts.flag,
    none: counts.none,
    shots,
    loop: 'match → review flags → match --apply (or hand-edit shots.json then match --apply --shots shots.json)',
  };
}

/** Below this a shot cut short to make room for the next one is too brief to read. */
export const MIN_CLAMPED_HOLD = 0.4;

/**
 * A short sentence is padded to MIN_HOLD, which can run past the start of the next placed
 * shot on the same lane; `--apply` then overlapped and rolled the whole transaction back.
 * Walk the placed shots in timeline order: cut a shot back to the next one's start when that
 * still leaves ≥ MIN_CLAMPED_HOLD on screen, otherwise demote it to a flag. Walked from the
 * end so a demoted shot no longer counts as anyone's "next".
 */
function clampToNext(shots, planOptions) {
  const placed = shots.filter(shot => shot.decision === 'place' && Number.isFinite(shot.timeline?.start))
    .sort((a, b) => a.timeline.start - b.timeline.start);
  let next = placed.at(-1);
  for (let i = placed.length - 2; i >= 0; i--) {
    const shot = placed[i];
    const gap = r3(next.timeline.start - shot.timeline.start);
    if (shot.onScreen <= gap + 1e-6) { next = shot; continue; }
    if (gap >= MIN_CLAMPED_HOLD) {
      shot.onScreen = gap;
      shot.source = { ...shot.source, out: r3(shot.source.in + gap) };
      shot.reasons = [...(shot.reasons || []), 'clamped-to-next'];
      shot.ops = planShotOps(shot, planOptions);
      next = shot;
    } else {
      shot.decision = 'flag';
      shot.reasons = [...(shot.reasons || []), 'overlaps-next'];
      shot.ops = [];
    }
  }
}

function assertNoScreenOverlap(operations) {
  const byTrack = new Map();
  for (const op of operations) {
    if (op.op !== 'layout.screen' && op.op !== 'clip.add') continue;
    const key = String(op.track ?? op.op).replace(/-wide$/, '');       // a card and a split at one time: one hides the other
    if (!byTrack.has(key)) byTrack.set(key, []);
    byTrack.get(key).push(op);
  }
  for (const [track, ops] of byTrack) {
    const ordered = [...ops].sort((a, b) => Number(a.at) - Number(b.at));
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1], cur = ordered[i];
      if (Number(prev.at) + Number(prev.duration) > Number(cur.at) + 0.008) {     // half a frame at 60 a second
        throw new CapcutError(
          `match: ${prev.desc || 'a shot'} (${prev.at}s for ${prev.duration}s) overlaps ${cur.desc || 'the next shot'} `
          + `(${cur.at}s) on track ${track}. Shorten or drop one in shots.json, then match --apply --shots.`,
          { code: 'CLIP_OVERLAP', exitCode: 2, details: { track, shots: [prev.desc, cur.desc] } },
        );
      }
    }
  }
}

/**
 * The operations of every placed shot: its own `ops`, else made from its recording, its place and its
 * source window. A shot whose clip is in `standing` (segment ids) was placed before and stays as it is:
 * `kept` counts those, `clips` has the ids of all.
 */
export function shotsToSpec(result, { probe = probeMedia, standing = new Set() } = {}) {
  const operations = [], all = [], clips = [], sizes = new Map();
  let kept = 0;
  // A size that nobody wrote is measured: without it the writers take the size of the face, and the picture stands wrong.
  const measured = media => {
    if (!sizes.has(media)) {
      const { duration, ...size } = probe(media);
      sizes.set(media, { ...size, mediaDuration: duration });
    }
    return sizes.get(media);
  };
  for (const shot of result.shots || []) {
    if (shot.decision !== 'place') continue;
    const { screen, width, height, mediaDuration } = result, media = shot.media || screen;
    if (media === screen && width) sizes.set(media, { width, height, mediaDuration });
    const ops = shot.ops?.length ? withIds(shot.ops.map(op => (op.media && !op.width ? { ...op, ...measured(op.media) } : op)))
      : media && shot.timeline && shot.source ? planShotOps(shot, { screen, ...measured(media) }) : [];
    if (!ops.length) {
      throw new CapcutError(`Shot ${shot.id} has "decision": "place", but nothing to place. Give it "media" (the recording), `
        + '"timeline": {"start", "end"} and "source": {"in", "out"}, all in seconds.', { code: 'BAD_SHOTS', exitCode: 2 });
    }
    const ids = ops.filter(op => op.media).map(op => op.id);
    all.push(...ops);
    clips.push(...ids);
    if (ids.length && ids.every(id => standing.has(id))) kept++;
    else operations.push(...ops);
  }
  assertNoScreenOverlap(all);
  return { version: 1, name: 'match', operations, clips, kept };
}

/** True when every op is one applyOperations already dispatches. */
export function writersAccept(operations) {
  const accepted = [];
  const rejected = [];
  for (const op of operations || []) {
    if (!MATCH_WRITER_OPS.includes(op.op)) {
      rejected.push({ op: op.op, code: 'UNSUPPORTED_OPERATION' });
      continue;
    }
    try {
      applyOperations({ materials: { videos: [] }, tracks: [], canvas_config: { width: 1080, height: 1920 } }, [op], {
        dryRun: true, projectDir: null, group: 'root',
      });
      accepted.push(op.op);
    } catch (error) {
      if (error instanceof CapcutError && error.code === 'UNSUPPORTED_OPERATION') {
        rejected.push({ op: op.op, code: error.code });
      } else {
        accepted.push(op.op);
      }
    }
  }
  return { ok: rejected.length === 0, accepted, rejected };
}

export function loadBoxesAtTimes(media, times, { cacheDir } = {}) {
  if (!media || !times?.length) return {};
  const python = pythonForTool('find.py');
  const tools = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools');
  const script = [
    'import json,sys',
    'sys.path.insert(0, sys.argv[1])',
    'import find',
    'media, times, cache = sys.argv[2], json.loads(sys.argv[3]), sys.argv[4] or None',
    'print(json.dumps({str(t): find.ocr_boxes(media, float(t), cache_dir=cache) for t in times}))',
  ].join('; ');
  const result = spawnSync(python.executable, [
    '-c', script, tools, path.resolve(media), JSON.stringify(times), cacheDir ? path.resolve(expandHome(cacheDir)) : '',
  ], { cwd: tools, encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.error?.message || 'ocr_boxes failed').trim();
    throw new CapcutError(
      `match could not find the text on the screen: ${detail}`,
      { code: 'MATCH_NO_OCR', exitCode: 2 },
    );
  }
  try {
    const parsed = JSON.parse(String(result.stdout || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new CapcutError('match got invalid OCR box JSON from find.ocr_boxes.', {
      code: 'MATCH_NO_OCR', exitCode: 2,
    });
  }
}

/** The talking head's media and material: the principal track, never a screen recording. */
function principalMedia(doc, projectDir) {
  const videos = new Map((doc.materials?.videos || []).map(material => [material.id, material]));
  let tracks;
  try { tracks = [principalTrack(doc).track]; } catch {
    // No gapless principal: the first non-B-roll video, as before.
    tracks = (doc.tracks || []).filter(track => track.type === 'video' && track.flag !== 0);
  }
  for (const track of tracks) {
    for (const segment of track.segments || []) {
      const material = videos.get(segment.material_id);
      if (!material?.path) continue;
      if (material.type && material.type !== 'video') continue;
      if (isBrollSegment(segment, material)) continue;
      return { path: resolveMediaPath(material.path, projectDir) || material.path, material };
    }
  }
  return { path: null, material: null };
}

/**
 * Production loader. Tests pass the indexes on the options object and never reach here
 * for `~/Downloads/.video-index`.
 */
export function loadMatchInputs({
  screen, face, doc, projectDir, transcript, moments, boxes, clicks, words, cacheDir,
} = {}) {
  if (transcript || words) {
    return {
      transcript: transcript || { segments: [{ words }] },
      words,
      moments: moments || [],
      boxes,
      clicks: clicks || [],
    };
  }
  const loadedMoments = moments !== undefined ? moments : screen ? momentsFromSidecar(screen, projectDir) : [];
  if (!loadedMoments) {
    throw new CapcutError(
      `${path.basename(screen)} has no change.ndjson beside it. match looks in that list of screen changes, and only the rl2 screen recorder writes one. `
      + `With another recording, find the moment by words on the screen: capcutctl find "WORDS" --media ${shq(screen)} --shows. `
      + 'Then place the shot with `capcutctl add`, or write it in the shots file of edit.json.',
      { code: 'MATCH_NO_CHANGES', exitCode: 2 },
    );
  }
  const principal = !face && doc ? principalMedia(doc, projectDir) : { path: null, material: null };
  const facePath = face || principal.path;
  const loadedTranscript = loadTranscript(facePath, { cacheDir, transcript, words,
    material: principal.material, projectDir });
  if (!loadedTranscript) {
    throw new CapcutError(
      'match needs a Whisper transcript for the talking head. Pass --face FILE or inject words.',
      { code: 'MATCH_NO_TRANSCRIPT', exitCode: 2 },
    );
  }
  const loadedClicks = clicks !== undefined
    ? clicks
    : (screen ? loadClicks(screen, projectDir) : []);
  let loadedBoxes = boxes;
  if (loadedBoxes === undefined && screen && loadedMoments.length) {
    loadedBoxes = loadBoxesAtTimes(screen, loadedMoments.map(moment => moment.start), { cacheDir });
  }
  return {
    transcript: loadedTranscript,
    moments: loadedMoments,
    boxes: loadedBoxes,
    clicks: loadedClicks,
  };
}

export function readShotsFile(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(data) ? { shots: data, loop: null } : data;
  if (!Array.isArray(list?.shots)) {
    throw new CapcutError('--shots must be a shot list JSON from `capcutctl match`.', { code: 'BAD_SHOTS', exitCode: 2 });
  }
  // The list names its recordings from its own folder, as edit.json does.
  const found = row => (row.media ? { ...row, media: path.resolve(path.dirname(file), expandHome(row.media)) } : row);
  return { ...list, shots: list.shots.map(shot => ({ ...found(shot), ...(shot.ops ? { ops: shot.ops.map(found) } : {}) })) };
}

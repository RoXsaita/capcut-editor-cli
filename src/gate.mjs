/**
 * `gate` — is this edit ready to post?
 *
 * `finish` is a scorecard; `gate` is the blocking version of it, with every threshold read
 * from the profile's `density` block. It measures the motion grammar, not a motion quota:
 * rhythm is contrast, so it checks for dead stretches AND for crowding, for a hook AND for
 * rest windows, for graphics that have a sound, and for graphics inside the platform UI.
 *
 * Levels: FAIL blocks (exit 1). WARN is reported and must be named in the hand-off. NOTE neither blocks nor
 * warns: it is usual for a finished video, or only the full-rate export can tell. The gate reads the draft
 * only; it cannot see pixels or hear the mix. With an X-ray of the export, the measurement replaces the guess.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { allSegments, contentEndUs, maxSegmentEndUs, projectName, resolveMediaPath, shq } from './core.mjs';
import { paintedBox, projectAlphaLeaks } from './alpha.mjs';
import { blurredBackgrounds, captionStyleDrift } from './house-rules.mjs';
import { coldOpen, coveringLayout, cutPoints, faceClips, isNamedFace, isSolid, onlyFace, onlyStills, pictureChanges, principalTrack, talkingTrack, unnamedFaces } from './polish.mjs';
import { captionContext, captionPlacement, captionsUnderPlatform, circleMoveOverWord, isCaptionTrack, wordHalf } from './captions.mjs';
import { endcardBox } from './signature.mjs';
import { firstPictureProof, finishScorecard } from './finish.mjs';
import { isSoundEffect } from './loudness.mjs';
import { clipBox, clipOpacity, fileTimeUs, hidesBelow, safeZoneAdvice, safeZoneViolations } from './mograph-geometry.mjs';
import { loadProfile } from './profile.mjs';
import { findCircleScenes, splitGaps } from './layouts.mjs';
import { GRAPHIC_LABEL, isLayoutPlateDesc } from './repair.mjs';
import { lastVoice, seamWords } from './seam-words.mjs';
import { SEAM_HEAD_MAX_S, SEAM_TOTAL_MAX_S, headSilence, loadEnergy10, tailSilence } from './stress.mjs';

const S = us => (us || 0) / 1e6;
const r2 = n => Math.round(n * 100) / 100;
const MOVE_PROPS = new Set(['KFTypeScaleX', 'KFTypePositionX', 'KFTypePositionY', 'KFTypeRotation']);

const startOf = s => S(s.target_timerange?.start);
const endOf = s => S((s.target_timerange?.start || 0) + (s.target_timerange?.duration || 0));
const speedOf = s => (s.target_timerange?.duration ? (s.source_timerange?.duration || s.target_timerange.duration) / s.target_timerange.duration : 1);

/** Graphic entrances: mograph clips, logo pops, endcard, native motion layers, text. One per start frame. */
export function graphicEvents(doc) {
  let principal = null;
  try { principal = principalTrack(doc); } catch { /* no principal */ }
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const out = [];
  const seen = new Set();
  const captionTracks = new Map();
  const captionTrack = track => {
    if (!captionTracks.has(track)) captionTracks.set(track, isCaptionTrack(doc, track));
    return captionTracks.get(track);
  };
  for (const { track, trackIndex: index, segment } of allSegments(doc)) {
    const desc = segment.desc || '';
    if (captionTrack(track)) continue;   // word captions are subtitles, not graphic beats
    const isGraphic = GRAPHIC_LABEL.test(desc) || (track.name || '').startsWith('motion:')
      || track.type === 'text' || (principal && index > principal.index && track.type === 'video'
        && !desc.startsWith('layout:') && !(track.name || '').startsWith('sig-') && !/^mograph-\d+$/.test(track.name || '')
        && !desc.startsWith('polish:') && !desc.startsWith('cursor'));
    if (!isGraphic) continue;
    const t = startOf(segment);
    const key = Math.round(t * 30);
    const media = videos.get(segment.material_id), mograph = media?.capcutctl_mograph || null;
    const kind = desc.startsWith('mograph:') ? 'mograph' : desc.startsWith('sig:logo') ? 'logo'
      : desc.startsWith('sig:endcard') ? 'endcard' : track.type === 'text' ? 'text' : 'overlay';
    if (seen.has(`${kind}:${key}`)) continue;          // a glow underlay is the same entrance
    seen.add(`${kind}:${key}`);
    out.push({ t: r2(t), end: r2(endOf(segment)), kind, desc, template: mograph?.template || null,
      box: mograph?.box && media.width > 0 && media.height > 0 ? clipBox(segment, media, doc.canvas_config) : mograph?.box || null,
      media: mograph ? segment.material_id : null, importVerified: mograph ? mograph.importVerified !== false : true,
      ...(mograph?.scene ? { scene: true } : {}), ...(isNamedFace(segment, videos) ? { face: true } : {}) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * The moves one clip's keyframes make, in timeline seconds. Per moving property: keys sorted,
 * pairs that do not change dropped, and consecutive legs joined into one run while they touch,
 * move the same way and at a rate within RUN_RATE of the run's own, so a per-frame ramp is one
 * move (not 30) and a snap followed by a slow drift stays a snap.
 */
const RUN_RATE = 3;
export function moveLegs(segment) {
  const t0 = startOf(segment), speed = speedOf(segment) || 1;
  // time_offset is SOURCE time (what CapCut writes and core's recut remaps), so a clip cut
  // from 187s holds keys near 187s, not near 0.
  const src0 = S(segment.source_timerange?.start || 0);
  const at = offset => t0 + (S(offset) - src0) / speed;
  const runs = [];
  for (const block of segment.common_keyframes || []) {
    if (!MOVE_PROPS.has(block.property_type)) continue;
    const keys = [...(block.keyframe_list || [])].sort((a, b) => a.time_offset - b.time_offset);
    let run = null;
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1], b = keys[i];
      const va = a.values?.[0] ?? 0, vb = b.values?.[0] ?? 0;
      const ta = at(a.time_offset), tb = at(b.time_offset);
      if (Math.abs(va - vb) < 1e-6 || tb <= ta) { if (run) { runs.push(run); run = null; } continue; }
      const rate = Math.abs(vb - va) / (tb - ta), sign = Math.sign(vb - va);
      const runRate = run ? Math.abs(run.to - run.from) / (run.end - run.start) : 0;
      if (run && Math.abs(run.end - ta) < 1e-6 && run.sign === sign
          && Math.max(rate, runRate) <= RUN_RATE * Math.min(rate, runRate)) {
        run.end = tb; run.to = vb;
        continue;
      }
      if (run) runs.push(run);
      run = { start: ta, end: tb, from: va, to: vb, sign, property: block.property_type };
    }
    if (run) runs.push(run);
  }
  return runs.map(({ sign: _sign, ...r }) => r).sort((x, y) => x.start - y.start);
}

/** Camera moves: every keyframe run whose value changes, in timeline seconds. */
export function cameraMoves(doc) {
  const out = [];
  for (const { track, segment } of allSegments(doc)) {
    if (track.type !== 'video') continue;
    if (GRAPHIC_LABEL.test(segment.desc || '')) continue;
    for (const run of moveLegs(segment)) out.push({ t: r2(run.start), end: r2(run.end), property: run.property });
  }
  // Scale + position of one move are one move.
  const merged = [];
  for (const m of out.sort((a, b) => a.t - b.t)) {
    const last = merged.at(-1);
    if (last && Math.abs(last.t - m.t) < 0.034 && Math.abs(last.end - m.end) < 0.034) continue;
    merged.push(m);
  }
  return merged;
}

/** Under this change nobody sees a clip move: 1% of scale, half a degree, a few pixels of travel. */
const SEEN = { KFTypeScaleX: 0.01, KFTypeRotation: 0.5 };
const isSeen = run => Math.abs(run.to - run.from) >= (SEEN[run.property] ?? 0.005);

/**
 * What moves, each thing once. The touching moves of one clip are one move (a shake keyed on every
 * frame is not 134 things), and clips that move together are one camera.
 */
function movers(doc) {
  const moves = [];
  for (const { track, segment } of allSegments(doc)) {
    if (track.type !== 'video') continue;
    let last = null;
    for (const run of moveLegs(segment).filter(isSeen)) {
      if (last && run.start <= last.end + 0.1) { last.end = Math.max(last.end, run.end); last.runs.push(run); }
      else moves.push(last = { t: run.start, end: run.end, runs: [run], clips: new Set([segment]) });
    }
  }
  const near = (a, b) => Math.abs(a.start - b.start) < 0.05 && Math.abs(a.end - b.end) < 0.05;
  const out = [];
  for (const m of moves.sort((a, b) => a.t - b.t)) {
    const same = out.findLast(o => m.t < o.end + 0.1 && o.runs.some(x => m.runs.some(y => near(x, y))));
    if (!same) { out.push(m); continue; }
    same.end = Math.max(same.end, m.end);
    same.runs.push(...m.runs);
    for (const clip of m.clips) same.clips.add(clip);
  }
  return out;
}

/** The moment when the most things move at once: { t, what: [names] }. A graphic that scales in is one thing. */
function busiestMoment(doc, graphics, end) {
  const enters = graphics.map(g => ({ t: g.t, end: g.t + 0.35, what: g.desc || g.template || g.kind }));
  const isEntrance = m => [...m.clips].every(s => enters.some(g => Math.abs(g.t - startOf(s)) < 0.03 && m.t < g.end));
  const things = [...enters, ...movers(doc).filter(m => m.t < end && !isEntrance(m))
    .map(m => ({ t: m.t, end: Math.max(m.end, m.t + 0.1), what: [...m.clips][0].desc || 'a clip' }))];
  let top = { t: null, what: [] };
  for (const { t } of things) {
    const what = things.filter(x => x.t <= t + 0.017 && x.end > t + 0.017).map(x => x.what);
    if (what.length > top.what.length) top = { t, what };
  }
  return top;
}

/** Under this volume (-30 dB) nobody hears an effect. Of 10,877 effects in 290 real drafts, 1% are below it. */
const HEARD_VOLUME = 0.03;

export function sfxEvents(doc) {
  return allSegments(doc).filter(({ track, segment }) => isSoundEffect(track, segment))
    .map(({ segment: s }) => ({ t: r2(startOf(s)), end: r2(endOf(s)), desc: s.desc || '', heard: (s.volume ?? 1) >= HEARD_VOLUME }))
    .sort((a, b) => a.t - b.t);
}

function transitionNames(doc) {
  const byId = new Map((doc.materials?.transitions || []).map(m => [m.id, m.name || m.effect_id || 'transition']));
  const names = [];
  for (const { segment } of allSegments(doc)) {
    for (const ref of segment.extra_material_refs || []) if (byId.has(ref)) names.push(byId.get(ref));
  }
  return names;
}

function maxGap(times, from, to) {
  const pts = [from, ...times.filter(t => t > from && t < to), to].sort((a, b) => a - b);
  let worst = { gap: 0, from, to: from };
  for (let i = 1; i < pts.length; i++) {
    const gap = pts[i] - pts[i - 1];
    if (gap > worst.gap) worst = { gap: r2(gap), from: r2(pts[i - 1]), to: r2(pts[i]) };
  }
  return worst;
}

/** Every stretch in [from, to] with no event for longer than `limit`, worst first. */
export function gapsOver(times, from, to, limit) {
  const pts = [from, ...times.filter(t => t > from && t < to), to].sort((a, b) => a - b);
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const gap = pts[i] - pts[i - 1];
    if (gap > limit + 1e-9) out.push({ gap: r2(gap), from: r2(pts[i - 1]), to: r2(pts[i]) });
  }
  return out.sort((a, b) => b.gap - a.gap || a.from - b.from);
}

/** The white ring sits this much wider than the circle mask it frames (presets/layouts.json). */
const RING_PAD = 1.25;

/** The estimated ink box of the native end card word, at the largest scale it reaches. */
function nativeEndcardBox(doc, event) {
  const hit = allSegments(doc).find(({ segment }) => segment.desc === event.desc && r2(startOf(segment)) === event.t);
  const material = (doc.materials?.texts || []).find(m => m.id === hit?.segment.material_id);
  let text = '';
  try { text = JSON.parse(material?.content || '{}').text || ''; } catch { /* plain content */ }
  if (!text) return null;
  const keys = (hit.segment.common_keyframes || []).find(k => k.property_type === 'KFTypeScaleX')?.keyframe_list || [];
  const scale = Math.max(hit.segment.clip?.scale?.x ?? 1, ...keys.map(k => Number(k.values?.[0]) || 0));
  return endcardBox(text, scale, hit.segment.clip?.transform, doc.canvas_config);
}

/**
 * The avatar of a circle face on the canvas, in px from the top-left: centre from the clip's
 * transform, radius from the circle mask's width × the clip scale, padded out to the white ring.
 */
export function circleBox(doc, face) {
  const W = Number(doc.canvas_config?.width) || 1080, H = Number(doc.canvas_config?.height) || 1920;
  const media = (doc.materials?.videos || []).find(m => m.id === face.material_id) || {};
  const mw = Number(media.width) || W, mh = Number(media.height) || H;
  const fit = Math.min(W / mw, H / mh);
  const masks = new Map((doc.materials?.common_mask || []).map(m => [m.id, m]));
  const mask = (face.extra_material_refs || []).map(id => masks.get(id)).find(Boolean);
  const maskWidth = Number(mask?.config?.width) || 1;
  const scale = face.clip?.scale?.x ?? 1;
  const r = (maskWidth * mw * fit * scale) / 2 * RING_PAD;
  const cx = W / 2 + (face.clip?.transform?.x ?? 0) * W / 2;
  const cy = H / 2 - (face.clip?.transform?.y ?? 0) * H / 2;
  return { x0: Math.round(cx - r), x1: Math.round(cx + r), y0: Math.round(cy - r), y1: Math.round(cy + r) };
}

/**
 * Captions that sit on the face. Captions are native text, so qa cannot draw them and only a
 * watch in CapCut shows them; this is the geometric version. Full face: the head fills about
 * 10–70% of the clip height, so a caption belongs between the chin and y 1500 (position 26-27). Split
 * with the face below the seam: the caption rides the seam, never inside the face half. Circle:
 * the caption keeps clear of the avatar and its ring, also while the circle shrinks or grows. Every caption layer counts, whoever wrote it.
 */
export function captionsOnFace(doc, projectDir = null) {
  const context = captionContext(doc, projectDir), principal = talkingTrack(doc);
  if (!context) return [];
  const H = Number(doc.canvas_config?.height) || 1920;
  const out = [];
  for (const track of doc.tracks || []) {
    if (!isCaptionTrack(doc, track)) continue;
    for (const segment of track.segments || []) {
      const pass = circleMoveOverWord(doc, segment, context);
      if (pass) { out.push({ t: r2(pass.from), y: segment.clip?.transform?.y ?? 0, layout: 'circle-move', until: r2(pass.to) }); continue; }
      const place = captionPlacement(doc, segment, context);
      if (!place || place.covered) continue;
      if (coveringLayout(doc, place.t, principal) === 'circle') {
        const box = circleBox(doc, place.face);
        const cy = H / 2 - place.y * H / 2;
        const x = (Number(doc.canvas_config?.width) || 1080) / 2 * (1 + (segment.clip?.transform?.x ?? 0)), w = wordHalf(doc, segment).w;
        if (cy > box.y0 && cy < box.y1 && x - w < box.x1 && x + w > box.x0) out.push({ t: r2(startOf(segment)), y: place.y, layout: 'circle', box });
        continue;
      }
      if (!place.onFace) continue;
      out.push({ t: r2(startOf(segment)), y: place.y, layout: place.layout, ...(place.near ? { near: true } : {}) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Moments inside the edit that no video clip on any track covers: the canvas shows, black. */
export function blankMoments(doc, end) {
  const spans = allSegments(doc).filter(({ track, segment: s }) => track.type === 'video' && s.target_timerange && clipOpacity(s, track) > 0)
    .map(({ segment: s }) => [S(s.target_timerange.start), S(s.target_timerange.start + s.target_timerange.duration)])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  let reach = 0;
  for (const [start, stop] of [...spans, [end, end]]) {
    if (reach >= end) break;
    if (start - reach > 0.02) out.push({ t: r2(reach), end: r2(Math.min(start, end)) });
    reach = Math.max(reach, stop);
  }
  return out;
}

/**
 * Screen cards and circle scenes with nothing behind them. A card or circle leaves most of the
 * canvas to whatever is below it; under a screen card the face is hidden, so without the room
 * plate (layout:screen-blur / layout:background-blur on a lower track) that is black. A visible
 * principal clip under it also fills the frame, and a frame scaled to the whole canvas leaves
 * nothing to fill. Spans are covered by the union of what is below, so plates cut at A-roll
 * seams still count.
 */
export function cardsOverBlack(doc, projectDir = null) {
  const PLATES = new Set(['layout:screen-blur', 'layout:background-blur']);
  let principalIndex = -1;
  try { principalIndex = principalTrack(doc).index; } catch { /* no principal track */ }
  const rows = allSegments(doc).filter(({ track }) => track.type === 'video');
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const covered = (trackIndex, range) => {
    const start = range.start, stop = range.start + range.duration;
    const fills = row => {
      const s = row.segment, m = videos.get(s.material_id), a = Math.max(start, s.target_timerange.start), b = Math.min(stop, s.target_timerange.start + s.target_timerange.duration);
      return b > a && [0.02, 0.5, 0.98].every(k => hidesBelow(doc, row, m, S(a + k * (b - a)), { opaque: () => isSolid(s, m, projectDir) }));
    };
    const under = rows.filter(row => row.trackIndex < trackIndex && clipOpacity(row.segment, row.track) > 0
      && (PLATES.has(row.segment.desc) || row.trackIndex === principalIndex || fills(row)))
      .map(({ segment: s }) => [s.target_timerange.start, s.target_timerange.start + s.target_timerange.duration])
      .sort((a, b) => a[0] - b[0]);
    let reach = start;
    for (const [a, b] of under) {
      if (a > reach + 20000) break;
      reach = Math.max(reach, b);
      if (reach >= stop - 20000) return true;
    }
    return reach >= stop - 20000;
  };
  const out = [];
  for (const { segment, trackIndex } of rows) {
    if (segment.desc !== 'layout:screen-frame') continue;
    if ((segment.clip?.scale?.x ?? 1) >= 1 && (segment.clip?.scale?.y ?? 1) >= 1) continue;
    if (!covered(trackIndex, segment.target_timerange)) {
      out.push({ kind: 'screen card', t: r2(startOf(segment)), end: r2(endOf(segment)) });
    }
  }
  for (const scene of findCircleScenes(doc)) {
    if (!covered(scene.trackIndex, scene.range)) {
      out.push({ kind: 'circle', t: r2(S(scene.range.start)), end: r2(S(scene.range.start + scene.range.duration)) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * A wrong crop jumps once and then stays. A hit, a shake or the last step of an eased move also moves in
 * the three frames before or after the jump, by 2% of the jump or more.
 */
function keepsMoving(segment, run) {
  const t0 = startOf(segment), speed = speedOf(segment) || 1, src0 = S(segment.source_timerange?.start || 0);
  const keys = (segment.common_keyframes || []).filter(b => b.property_type === run.property).flatMap(b => b.keyframe_list || [])
    .map(k => ({ t: t0 + (S(k.time_offset) - src0) / speed, v: Number(k.values?.[0] ?? 0) }));
  const share = 0.02 * Math.abs(run.to - run.from), near = 3.1 / 30;
  return keys.some(k => (k.t > run.end + 1e-3 && k.t - run.end <= near && Math.abs(k.v - run.to) >= share)
    || (k.t < run.start - 1e-3 && run.start - k.t <= near && Math.abs(k.v - run.from) >= share));
}

/**
 * A shot that opens on one framing and snaps to another a few frames later: the first frames
 * show the wrong crop. A deliberate punch lands later in the shot; a snap inside the opening
 * 0.6s is a framing bug (a real edit, 2026-10-04: every terminal shot opened mis-cropped).
 */
export function openingSnaps(doc, { within = 0.6, snap = 0.15 } = {}) {
  const out = [];
  for (const { track, segment } of allSegments(doc)) {
    if (track.type !== 'video' || GRAPHIC_LABEL.test(segment.desc || '')) continue;
    const t0 = startOf(segment);
    // A run keyed at the first frame, or from before the window into it, still shows on screen
    // after the cut; only a run that has finished by the first frame is invisible.
    for (const run of moveLegs(segment)) {
      if (!isSeen(run) || endOf(segment) - run.end < 0.1 || keepsMoving(segment, run)) continue;
      if (run.end - run.start <= snap + 1e-3 && run.end > t0 + 1e-3 && run.start < t0 + within) {
        out.push({ t: r2(Math.max(run.start, t0)), track: track.name || '' });
        break;
      }
    }
  }
  return [...new Map(out.map(o => [`${o.track}:${o.t}`, o])).values()].sort((x, y) => x.t - y.t);
}

/**
 * Dead air at the A-roll seams, from the same energy index and thresholds `cut` lints with
 * (stress.mjs SOFT_DB / SEAM_*): for each pair of adjacent principal clips, the silence that ends
 * clip A and the silence that opens clip B, in timeline seconds (÷ speed), plus any empty gap
 * between them. Dead air when the head is over SEAM_HEAD_MAX_S or the whole pause is over
 * SEAM_TOTAL_MAX_S, unless a declared pause (timeline seconds) falls inside it. A sound effect over
 * the seam fills it: only what it leaves open counts. A clip split in place (same media, contiguous
 * source and timeline) is not a seam. `energyFor(material)` is
 * injectable; by default it reads the index `cut` wrote. Returns { seams, findings, unchecked }.
 */
export function seamSilences(doc, { projectDir = null, pauses = [], fps = 30, energyFor = null } = {}) {
  let principal = null;
  try { principal = principalTrack(doc); } catch { return { seams: 0, findings: [], unchecked: [] }; }
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const cache = new Map();
  const energy = material => {
    if (!cache.has(material.id)) {
      let e = null;
      try {
        e = energyFor ? energyFor(material)
          : loadEnergy10(resolveMediaPath(material.path, projectDir) || material.path, { material, projectDir });
      } catch { e = null; }
      cache.set(material.id, Array.isArray(e?.db) && e.db.length ? e : null);
    }
    return cache.get(material.id);
  };
  const frameUs = 1e6 / (fps || 30);
  const clips = (principal.track.segments || [])
    .filter(s => s.target_timerange && s.source_timerange && videos.get(s.material_id)?.type !== 'photo'
      // Plates and screen layers are not A-roll; a legacy `layout:<name>` tag on the face is.
      && !isLayoutPlateDesc(s.desc))
    .sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  const findings = [], unchecked = new Set(), effects = sfxEvents(doc).filter(e => e.heard);
  /** The longest part of a..b that no sound effect covers. */
  const open = (a, b) => {
    let from = a, longest = 0;
    for (const e of effects) if (e.end > from && e.t < b) { longest = Math.max(longest, e.t - from); from = e.end; }
    return Math.max(longest, b - from);
  };
  let seams = 0;
  for (let i = 1; i < clips.length; i++) {
    const A = clips[i - 1], B = clips[i];
    // A muted clip cannot be silent: the voice is on its own track then, and speech-gaps measures it on the export.
    if (A.volume === 0 || B.volume === 0) continue;
    const aEndUs = A.target_timerange.start + A.target_timerange.duration;
    const gapUs = Math.max(0, B.target_timerange.start - aEndUs);
    const aSrcEnd = A.source_timerange.start + A.source_timerange.duration;
    if (A.material_id === B.material_id && gapUs <= frameUs
        && Math.abs(B.source_timerange.start - aSrcEnd) <= frameUs) continue;   // a split, not a seam
    seams++;
    const ma = videos.get(A.material_id), mb = videos.get(B.material_id);
    const ea = ma ? energy(ma) : null, eb = mb ? energy(mb) : null;
    if (!ea || !eb) {
      for (const [m, e] of [[ma, ea], [mb, eb]]) if (!e) unchecked.add(path.basename(m?.path || A.material_id));
      continue;
    }
    const tail = tailSilence(ea, S(aSrcEnd)) / (speedOf(A) || 1);
    const head = headSilence(eb, S(B.source_timerange.start)) / (speedOf(B) || 1);
    const at = S(aEndUs), gap = S(gapUs), total = tail + gap + head, from = at - tail, to = at + gap + head;
    if (!(open(at + gap, to) > SEAM_HEAD_MAX_S + 1e-9 || open(from, to) > SEAM_TOTAL_MAX_S + 1e-9)) continue;
    if (pauses.some(p => p >= from - 0.1 && p <= to + 0.1)) continue;
    // Ripple out the silence but keep ~0.1s of it beside the words on each side.
    const cutFrom = r2(at - Math.max(0, tail - 0.1)), cutTo = r2(at + gap + Math.max(0, head - 0.1));
    findings.push({ t: r2(at), tail: r2(tail), head: r2(head), gap: r2(gap), total: r2(total),
      ...(cutTo > cutFrom ? { ripple: { from: cutFrom, to: cutTo } } : {}) });
  }
  return { seams, findings, unchecked: [...unchecked] };
}

/** Caption layers with words on them, whoever wrote them (captions:*, SRT, CapCut auto-captions). */
export function captionLayers(doc) {
  return (doc.tracks || []).filter(t => isCaptionTrack(doc, t) && (t.segments || []).length)
    .map(t => ({ name: t.name || '(unnamed)', words: t.segments.length,
      start: r2(Math.min(...t.segments.map(startOf))), end: r2(Math.max(...t.segments.map(endOf))) }));
}

// The house ender: a native sig:endcard, or a clip that is named as one ("ender", "follow"). `render` and `follow-up` are not.
const ENDER = /end-?card|(^|[^a-z])(ender|follow)(?![a-z]|[-_ ]?(up|along|through)(?![a-z]))/i;

/** The follow ender / endcard that closes the video (it runs to the last frame), or null. */
export function endingCard(doc, end) {
  let pointer = null;
  const media = new Map([...(doc.materials?.videos || []), ...(doc.materials?.texts || [])].map(m => [m.id, m]));
  for (const { track, segment } of allSegments(doc)) {
    const desc = segment.desc || '';
    if (/sfx/i.test(desc) || track.type === 'audio') continue;
    const file = path.basename(media.get(segment.material_id)?.path || '');
    if (!(ENDER.test(desc) || ENDER.test(track.name || '') || ENDER.test(file))) continue;
    const a = startOf(segment), b = endOf(segment);
    if (!(b >= end - 0.1 && a < end)) continue;
    const hit = { t: r2(a), end: r2(b), desc: desc || track.name || file };
    if (!desc.startsWith('motion:') && !(track.name || '').startsWith('motion:')) return hit;
    pointer ??= hit;
  }
  return pointer;
}

/** Longest stretch in [from, to) with no graphic on screen. */
function longestClear(graphics, from, to) {
  const spans = graphics.map(g => [Math.max(from, g.t), Math.min(to, g.end)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  let cursor = from, best = 0;
  for (const [a, b] of spans) { best = Math.max(best, a - cursor); cursor = Math.max(cursor, b); }
  return r2(Math.max(best, to - cursor));
}

/** Seconds of slack between the draft's end and the edit's before a tail counts as parked. */
export const TAIL_TOLERANCE_S = 0.15;

/** How far CapCut would export: the declared duration or the last segment end, whichever is later. */
export function draftTailSeconds(doc) {
  return S(Math.max(maxSegmentEndUs(doc), Number.isFinite(doc?.duration) ? doc.duration : 0));
}

const NO_FACE = 'not checked: no face found in the draft. Name its clips "face …" if there is one (spec op segment.patch, set.desc)';
/**
 * Captions on a face. `movingOnly` is for an export whose X-ray looked at the faces themselves
 * (layout.caption_over_face): it reads five frames a second, so only a circle that moves over a word can slip by.
 */
function captionFaceCheck(doc, end, { projectDir = null, movingOnly = false } = {}) {
  const all = captionsOnFace(doc, projectDir).filter(c => c.t < end && (!movingOnly || c.layout === 'circle-move'));
  const sure = all.filter(c => !c.near), hits = sure.length ? sure : all;
  const row = { id: 'caption-face', level: sure.length || !all.length ? 'FAIL' : 'WARN', ok: !hits.length, value: null, target: null };
  if (!hits.length && !movingOnly && !captionContext(doc)?.faces.length && captionLayers(doc).length) {
    return { ...row, level: 'NOTE', ok: false, message: `${NO_FACE}; the export is measured` };
  }
  const fix = [
    hits.some(c => c.layout === 'circle') && 'circle → keep clear of the avatar',
    hits.some(c => c.layout === 'circle-move') && 'circle that shrinks or grows → show the word before or after it passes — capcutctl captions --reposition --clamp --project NAME',
    hits.some(c => !c.layout.startsWith('circle')) && 'full face → position 27, split → the seam (67; 50 in older drafts) — capcutctl captions --reposition --project NAME; no room under the chin → move the face up or zoom less',
  ].filter(Boolean).join('; ');
  return { ...row, message: hits.length
    ? `${hits.length} caption(s) ${sure.length ? 'on the face' : 'close to the chin, look at the frame'}, first at ${hits.slice(0, 4).map(c => `${c.t}s (${c.layout}, y=${c.y})`).join(', ')}: ${fix}`
    : `captions clear of the face${movingOnly ? ' in the export' : ''}` };
}

export function gateReport(doc, { projectDir = null, profile = loadProfile(), pauses = [], energyFor = null, seamAudio = null } = {}) {
  const d = profile.density;
  const fps = profile.canvas.fps;
  const end = S(contentEndUs(doc, projectDir));
  const checks = [];
  const add = (id, level, ok, message, value = null, target = null, extra = null) =>
    checks.push({ id, level, ok, message, value, target, ...(extra || {}) });

  const graphics = graphicEvents(doc).filter(g => g.t < end);
  const moves = cameraMoves(doc).filter(m => m.t < end);
  const sfx = sfxEvents(doc);
  const cuts = cutPoints(doc, { projectDir, minGap: 0.05 }).map(c => c.t).filter(t => t < end);
  const changes = pictureChanges(doc, { projectDir }).map(c => c.t).filter(t => t < end);
  const visual = [...new Set([...cuts, ...changes, ...moves.map(m => m.t), ...graphics.map(g => g.t),
    ...graphics.map(g => g.end).filter(t => t < end)].map(r2))].sort((a, b) => a - b);

  // Hook and proof. The draft knows when a clip starts, not what moves inside a finished one: those rows are
  // `unseen`, a note until the X-ray has measured the export.
  const faceOnly = onlyFace(doc, { projectDir }), stills = onlyStills(doc, { projectDir }), mayMove = t => !faceOnly(t) && !stills(t);
  const hook = visual.find(t => t <= d.hookEventBy + 1e-6);
  if (hook == null && mayMove(0.1)) {
    add('hook', 'NOTE', false, `opens on a finished clip: the draft cannot see if it moves in the first ${d.hookEventBy}s`, visual[0] ?? null, d.hookEventBy, { unseen: true });
  } else {
    add('hook', 'FAIL', hook != null, hook != null
      ? `first visual event at ${hook}s` : `nothing moves in the first ${d.hookEventBy}s — open on a snap punch, a hook title or the proof`,
    hook ?? (visual[0] ?? null), d.hookEventBy);
  }
  const proofMiss = coldOpen(doc, { seconds: d.proofBy, projectDir }), first = firstPictureProof(doc, { projectDir });
  // One cause, one row: without a face, or without proof by proofBy, the first 5s say nothing new.
  if (!faceClips(doc, talkingTrack(doc)).size) add('proof', 'NOTE', false, NO_FACE);
  else {
    add('proof', 'FAIL', !proofMiss, proofMiss ? `no proof on screen by ${d.proofBy}s: only the face${first.ok ? '' : ', for most of the first 5s'}` : `proof on screen by ${d.proofBy}s`);
    if (!proofMiss) add('first-picture', 'FAIL', first.ok, first.ok ? 'first picture is proof' : 'most of the first 5s are only the face');
  }

  // Rhythm.
  // Every stretch over the limit, not just the worst: an agent that fixes one should not have
  // to re-run the gate to find the next. Fix them with a punch or a graphic on the spoken beat.
  const stat = maxGap(visual, 0, end);
  const long = gapsOver(visual, 0, end, d.maxStatic);
  const pictureTimes = g => Array.from({ length: Math.ceil((g.to - g.from) * 10) }, (_, i) => g.from + i / 10).filter(mayMove);
  const still = long.filter(g => gapsOver(pictureTimes(g), g.from, g.to, d.maxStatic).length);
  const stretches = still.length ? still : long;
  const listed = stretches.slice(0, 6).map(g => `${g.gap}s (${g.from}–${g.to}s)`).join(', ')
    + (stretches.length > 6 ? `, +${stretches.length - 6} more` : '');
  add('max-static', long.length && !still.length ? 'NOTE' : 'FAIL', !long.length, still.length
    ? `${still.length} stretch(es) over ${d.maxStatic}s of only the face, or a photo that stands still: ${listed}: add a punch or a graphic on a spoken beat`
    : long.length ? `${long.length} stretch(es) over ${d.maxStatic}s inside a finished clip: ${listed}: the draft cannot see if they move`
      : `longest stretch without a visual change: ${stat.gap}s (${stat.from}–${stat.to}s)`, stat.gap, d.maxStatic,
  long.length ? { stretches, ...(still.length ? {} : { unseen: true }) } : null);
  const opening = maxGap(visual, 0, Math.min(end, d.openingSeconds));
  add('opening-density', 'NOTE', opening.gap <= d.openingMaxGap, `opening ${d.openingSeconds}s: longest gap ${opening.gap}s (${opening.from}–${opening.to}s)`, opening.gap, d.openingMaxGap);
  const droughts = [];
  const gTimes = graphics.map(g => g.t);
  const gg = maxGap(gTimes, Math.min(end, d.openingSeconds), end);
  if (gg.gap > d.graphicEvery[1]) droughts.push(gg);
  add('graphic-cadence', 'NOTE', !droughts.length, droughts.length
    ? `no graphic for ${gg.gap}s (${gg.from}–${gg.to}s); target one every ${d.graphicEvery[0]}–${d.graphicEvery[1]}s`
    : `graphics every ≤${d.graphicEvery[1]}s`, gg.gap, d.graphicEvery[1]);
  const noRest = [];
  for (let w = d.openingSeconds; w < end - 1; w += d.restPer) {
    const clear = longestClear(graphics, w, Math.min(end, w + d.restPer));
    if (clear < d.restWindowSeconds && Math.min(end, w + d.restPer) - w >= d.restWindowSeconds) noRest.push(`${r2(w)}–${r2(Math.min(end, w + d.restPer))}s`);
  }
  add('rest-windows', 'WARN', !noRest.length, noRest.length ? `no ${d.restWindowSeconds}s rest from overlays in ${noRest.join(', ')}` : 'rest windows present');

  // Crowding.
  const crowd = busiestMoment(doc, graphics, end), n = crowd.what.length;
  add('simultaneity', 'FAIL', n <= d.maxSimultaneous, n > d.maxSimultaneous
    ? `${r2(crowd.t)}s: ${n} things move at once (limit ${d.maxSimultaneous}): ${crowd.what.slice(0, 5).map(w => `"${w}"`).join(', ')}. Start one 0.4 s later`
    : `at most ${n} thing(s) move at once`, n, d.maxSimultaneous);
  const tooClose = [];
  for (let i = 1; i < graphics.length; i++) {
    if ((graphics[i].t - graphics[i - 1].t) * fps < d.entranceMinGapFrames) tooClose.push(`${graphics[i - 1].t}/${graphics[i].t}s`);
  }
  add('entrance-spacing', 'FAIL', !tooClose.length, tooClose.length ? `entrances within ${d.entranceMinGapFrames} frames: ${tooClose.join(', ')}` : 'entrances spaced');
  // A title that stands on the first frame is the cover: it has no entrance, so it needs no sound and repeats nothing.
  const entrances = graphics.filter(g => g.t > 0.2);
  const repeats = [];
  const byTemplate = new Map();
  for (const g of entrances.filter(x => x.template)) {
    const last = byTemplate.get(g.template);
    if (last != null && g.t - last < d.templateRepeatGap) repeats.push(`${g.template} at ${last}s and ${g.t}s`);
    byTemplate.set(g.template, g.t);
  }
  add('template-repeat', 'FAIL', !repeats.length, repeats.length ? `same template within ${d.templateRepeatGap}s: ${repeats.join('; ')}` : 'no template repeats too soon');

  // Placement and pairing.
  // A scene is the whole frame by design; its readable text was proven clear of the UI when it
  // rendered (mograph scene-render refuses otherwise), and its sound is inside the clip.
  for (const g of graphics.filter(x => x.kind === 'endcard')) g.box ??= nativeEndcardBox(doc, g);
  // Every rendered graphic has an empty edge of 24 px, and 16 px more under the apps' text hide nothing. One that reaches
  // further is measured: its box also holds the shadow and the way in, which nobody misses. The box of a native end card is
  // its letters, without an edge.
  const { width: canvasW = 1080, height: canvasH = 1920 } = doc.canvas_config || {};
  const appZones = canvasH > canvasW ? profile.safeZones?.forbidden || [] : [];       // no app puts text over a wide video
  const mediaOf = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  // A list grows row by row, so the graphic is looked at several times between its way in and its way out.
  const looksAt = g => {
    const clip = allSegments(doc).find(({ segment: s }) => s.material_id === g.media && r2(startOf(s)) === g.t).segment, length = g.end - g.t;
    const from = g.t + Math.min(0.6, 0.3 * length), to = g.end - Math.min(0.5, 0.2 * length);
    return [0, 0.25, 0.5, 0.75, 1].map(k => fileTimeUs(clip, from + k * (to - from)) / 1e6);
  };
  const unsafe = graphics.filter(g => g.box && !g.scene).flatMap(g => {
    const slack = g.media ? 40 : 16;
    if (!appZones.length || !safeZoneViolations(g.box, profile, { slack }).length) return [];
    const media = g.media && mediaOf.get(g.media);
    const seen = media?.path && projectDir ? paintedBox(resolveMediaPath(media.path, projectDir), media, g.box, looksAt(g)) : null;
    const box = seen || g.box, zones = safeZoneViolations(box, profile, { slack: seen ? 16 : slack });
    return zones.length ? [{ g, box, zones }] : [];
  });
  const wayOut = ({ g, box }) => {
    const { shift } = safeZoneAdvice(box, profile);
    if (g.kind === 'endcard' || !shift) return '';
    return ` (move it ${Math.abs(shift.x || shift.y)} px ${shift.x ? (shift.x > 0 ? 'right' : 'left') : shift.y > 0 ? 'down' : 'up'})`;
  };
  add('safe-zones', 'FAIL', !unsafe.length, unsafe.length ? unsafe.map(x => `${x.g.template || x.g.kind} at ${x.g.t}s in ${x.zones.join('+')}${wayOut(x)}`).join('; ') + (unsafe.some(x => x.g.kind === 'endcard') ? ' (end card: keep the height capcutctl gives it; remove any later patch of its transform)' : '') : 'graphics clear of platform UI');
  const win = profile.sound.graphicSfxWindowSeconds;
  const silentAt = entrances.filter(g => g.kind !== 'text' && !g.scene && !g.face && !sfx.some(s => Math.abs(s.t - g.t) <= win + 0.15));
  // A long effects file holds many sounds: the draft cannot see when they come.
  const unpaired = silentAt.filter(g => !sfx.some(s => s.heard && s.end - s.t > 3 && s.t <= g.t && g.t < s.end)), inFile = silentAt.length - unpaired.length;
  add('graphic-sfx', 'FAIL', !unpaired.length, unpaired.length ? `graphics without a sound: ${unpaired.map(g => `${g.template || g.kind}@${g.t}s`).join(', ')}`
    + `. Put one there: capcutctl sfx --project NAME --sound pop --cues ${unpaired.map(g => g.t).join(',')}`
    : `every graphic has a sound${inFile ? ` (${inFile} inside one long effects file: listen)` : ''}`);
  const logos = graphics.filter(g => g.kind === 'logo').map(g => g.t);
  const chipClash = graphics.filter(g => g.template === 'brand-chip' && logos.some(t => Math.abs(t - g.t) <= d.brandChipLogoGap));
  checks.push(captionFaceCheck(doc, end, { projectDir }));
  // Without labels it is a guess which clips show the face, and a wrong guess switches its checks off: that is said.
  const { taken, open } = unnamedFaces(doc, { projectDir }), unsure = open.filter(c => c.t < end);
  add('face-label', 'WARN', !unsure.length, unsure.length
    ? `${unsure.slice(0, 4).map(c => `"${c.file}" at ${c.t}s`).join(', ')}${unsure.length > 4 ? `, +${unsure.length - 4} more` : ''}: the talking head? No label says it, so captions and proof are checked as if not. `
      + `${taken.length ? `Taken as the face: ${taken.slice(0, 2).map(f => `"${f}"`).join(', ')}${taken.length > 2 ? ' …' : ''}. ` : ''}`
      + 'Name every clip of the talking head "face …", the others "scene: …" (ids: capcutctl scenes; spec op segment.patch, set.desc)'
    : 'no other clip without a label may be the face');
  const under = captionsUnderPlatform((doc.tracks || []).filter(t => isCaptionTrack(doc, t)), appZones).filter(c => c.t < end);
  add('caption-safe', 'FAIL', !under.length, under.length
    ? `${under.length} caption(s) under the apps' own text, first at ${under.slice(0, 4).map(c => `${c.t}s (centre y ${c.y}, ${c.where})`).join(', ')}: keep positions 26-81, house line 27 — capcutctl captions --reposition --project NAME`
    : 'captions clear of the platform UI');
  const snaps = openingSnaps(doc).filter(x => x.t < end);
  add('opening-snap', 'FAIL', !snaps.length, snaps.length
    ? `shot re-frames with a snap just after it opens at ${snaps.map(x => `${x.t}s`).join(', ')}: start the shot on its final framing`
    : 'shots open on their final framing');
  const blurred = blurredBackgrounds(doc).filter(b => b.t < end);
  add('clear-background', 'FAIL', !blurred.length, blurred.length
    ? `${blurred.length} blurred background(s) at ${blurred.slice(0, 4).map(b => `${b.t}s (${b.kind})`).join(', ')}: never a blurred background — capcutctl layout background --project NAME swaps in the clear room plate`
    : 'no blurred backgrounds');
  const bare = cardsOverBlack(doc, projectDir).filter(c => c.t < end);
  add('card-background', 'FAIL', !bare.length, bare.length
    ? `${bare.length} card(s)/circle(s) over black at ${bare.slice(0, 4).map(c => `${c.t}–${c.end}s (${c.kind})`).join(', ')}: `
      + 'nothing under them but the canvas — put this video\'s own background under them, a full-frame clip on a lower track, '
      + 'or set brand.background.plate in your profile, then capcutctl layout background '
      + '--project NAME (circles) or --at SECONDS (a card)'
    : 'every card and circle has a background under it');
  const blank = blankMoments(doc, end), flash = blank.some(b => b.end - b.t < 0.5);
  // A short gap is a black flash; a longer one may be wanted (a title on black), so it is only named.
  add('blank-picture', flash ? 'FAIL' : 'WARN', !blank.length, blank.length
    ? `no picture at all at ${blank.slice(0, 4).map(b => `${b.t}–${b.end}s`).join(', ')}${blank.length > 4 ? `, +${blank.length - 4} more` : ''}: `
      + `${flash ? 'a black flash' : 'black, fine only if a title stands there'} — lengthen the clip before it or close the gap`
    : 'there is a picture at every moment');
  const empty = splitGaps(doc, projectDir).filter(g => g.t < end);
  add('layout-filled', 'FAIL', !empty.length, empty.length
    ? `${empty.length} split/circle stretch(es) with nothing behind the face: ${empty.slice(0, 6).map(g => `${g.t}–${g.end}s (${g.look})`).join(', ')}${empty.length > 6 ? `, +${empty.length - 6} more` : ''}; `
      + 'fill it (layout broll) or return to full face'
    : 'every split and circle has picture behind the face');
  const drift = captionStyleDrift(doc);
  add('caption-style', 'FAIL', !drift.off.length, drift.off.length
    ? `${drift.off.length} caption word(s) not in the house caption style, first ${drift.off.slice(0, 4).map(w => `"${w.text}"@${w.t}s`).join(', ')}: every word takes ${drift.house} — capcutctl captions --restyle --project NAME`
    : 'one caption style');
  const fin = profile.final || {};
  if (fin.captionsRequired !== false) {
    const layers = captionLayers(doc);
    add('captions', 'FAIL', layers.length === 1, layers.length === 1
      ? `one caption layer (${layers[0].words} words)`
      : layers.length ? `${layers.length} caption layers (${layers.map(l => l.name).join(', ')}): double captions — keep one`
        : 'no captions: capcutctl captions --project NAME');
  }
  const ender = endingCard(doc, end);
  add('ending', 'FAIL', Boolean(ender), ender ? `ends on the follow ender (${ender.desc} at ${ender.t}s)`
    : 'no ending on the last frame: edit.json endcard, or capcutctl ending. If your own last clip is the ending, name it "ender: …"');
  if (fin.lengthWarnAbove) {
    add('length', 'WARN', end <= fin.lengthWarnAbove, `${r2(end)}s (45–60s ideal, 75s fine, warn above ${fin.lengthWarnAbove}s)`, r2(end), fin.lengthWarnAbove);
  }
  // CapCut exports to the end of the draft, not of the edit: a parked parts bin or a clip
  // overhanging the edit ships as dead tail (export then refuses with EXPORT_TAIL_PAST_CONTENT).
  const tail = draftTailSeconds(doc);
  add('parked-tail', 'WARN', tail <= end + TAIL_TOLERANCE_S, tail > end + TAIL_TOLERANCE_S
    ? `the draft runs to ${r2(tail)}s, past the edit's end at ${r2(end)}s: CapCut would export the tail — remove the parked/overhanging clips (spec op track.remove or segment.remove), then timeline.set duration ${r2(end)}`
    : 'the draft ends with the edit', r2(tail), r2(end));
  add('chip-and-logo', 'FAIL', !chipClash.length, chipClash.length ? `brand-chip and logo pop on one mention at ${chipClash.map(g => g.t).join(', ')}s` : 'no doubled brand mentions');

  // Seams.
  const score = finishScorecard(doc, { projectDir });
  add('same-screen-transitions', 'FAIL', !score.sameScreenTransitions.length, score.sameScreenTransitions.length
    ? `transitions on unchanged pictures at ${score.sameScreenTransitions.join(', ')}s` : 'transitions only on picture changes');
  const names = transitionNames(doc);
  const counts = names.reduce((m, n) => m.set(n, (m.get(n) || 0) + 1), new Map());
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const share = top ? top[1] / names.length : 0;
  add('seam-variety', 'FAIL', names.length < 4 || share <= profile.seams.maxShare,
    top ? `${top[0]} is ${Math.round(share * 100)}% of ${names.length} transitions` : 'no transitions', r2(share), profile.seams.maxShare);

  // Dead air at the A-roll seams: measured before export, from cut's own energy index.
  const silent = seamSilences(doc, { projectDir, pauses, fps, energyFor });
  const deadAir = silent.findings.filter(f => f.t < end);
  if (deadAir.length) {
    add('seam-silence', 'FAIL', false, `${deadAir.length} seam(s) with dead air: ${deadAir.slice(0, 4).map(f => `${f.t}s `
      + `(${f.total}s: tail ${f.tail} + ${f.gap ? `gap ${f.gap} + ` : ''}head ${f.head})${f.ripple ? ` → ripple --from ${f.ripple.from} --to ${f.ripple.to}` : ''}`).join('; ')}`
      + `${deadAir.length > 4 ? `; +${deadAir.length - 4} more` : ''}: tighten the seam, or declare a deliberate pause with --pause SECONDS`
      + `${silent.unchecked.length ? `; not checked: ${silent.unchecked.join(', ')}` : ''}`);
  } else if (silent.unchecked.length) {
    add('seam-silence', 'NOTE', false, `not checked: no energy index for ${silent.unchecked.join(', ')} (cut writes it); the export is measured (speech-gaps)`);
  } else {
    add('seam-silence', 'FAIL', true, silent.seams ? `no dead air at ${silent.seams} seam(s)` : 'no seams');
  }

  // Words cut open or said twice at those seams. A WARN: a loud cut can still sound clean, so listen.
  const wordCuts = seamWords(doc, { projectDir, ...(seamAudio || {}) });
  const clippedAt = wordCuts.clipped.filter(c => c.t < end), repeatedAt = wordCuts.repeated.filter(c => c.t < end);
  const gaps = [wordCuts.unchecked.length ? `sound not checked: ${wordCuts.unchecked.join(', ')}` : '',
    wordCuts.noWords.length ? `repeated words not checked (no transcript): ${wordCuts.noWords.join(', ')}` : ''].filter(Boolean).join('; ');
  const heard = [...clippedAt.map(c => `${c.t}s ${c.side === 'out' ? 'ends' : 'starts'} inside a sound`),
    ...repeatedAt.map(c => `${c.t}s says "${c.word}" again`)];
  add('seam-words', 'WARN', !heard.length && !gaps, (heard.length
    ? `${heard.length} cut(s) may clip or repeat a word: ${heard.join('; ')}. Listen to 1s each side, then move the cut into the nearest quiet frame`
    : wordCuts.seams ? `no clipped or repeated word found at ${wordCuts.seams} cut(s)` : 'no cuts') + (gaps ? `; ${gaps}` : ''));

  // Alpha overlays must be premultiplied: CapCut adds a straight file's hidden colour to the frame.
  // The row is always there: an overlay the gate could not read is named, never passed.
  const usedIds = new Set((doc.tracks || []).flatMap(t => (t.segments || []).map(s => s.material_id)));
  const overlays = (doc.materials?.videos || []).some(m => usedIds.has(m.id) && /\.(mov|mxf)$/i.test(m.path || ''));
  if (!overlays) add('alpha-premultiplied', 'FAIL', true, 'no alpha overlays');
  else if (!projectDir) add('alpha-premultiplied', 'WARN', false, 'not checked: no project directory to resolve the overlays');
  else {
    let found = null, reason = null;
    try { found = projectAlphaLeaks(doc, projectDir, { resolve: resolveMediaPath }); } catch (error) { reason = String(error.message || error).split('\n')[0]; }
    if (!found) add('alpha-premultiplied', 'WARN', false, `not checked: ${reason}`);
    else if (found.leaks.length) {
      const skipped = found.unchecked.length ? `; not checked: ${found.unchecked.map(u => path.basename(u.file)).join(', ')}` : '';
      add('alpha-premultiplied', 'FAIL', false, `${found.leaks.length} overlay(s) carry straight alpha CapCut paints as a haze: ${found.leaks.map(l => path.basename(l.file)).join(', ')} — capcutctl alpha --project NAME${skipped}`);
    } else if (found.unchecked.length) {
      add('alpha-premultiplied', 'WARN', false, `not checked: ${found.unchecked.map(u => `${path.basename(u.file)} (${u.reason})`).join(', ')}`);
    } else add('alpha-premultiplied', 'FAIL', true, 'alpha overlays premultiplied');
  }

  // Things the gate cannot see. These two are true of nearly every draft, so they are NOTEs
  // (one line in the hand-off), not WARNs that bury the real ones; an export X-ray clears them.
  const unverified = graphics.filter(g => g.kind === 'mograph' && !g.importVerified);
  add('mograph-import', 'NOTE', !unverified.length, unverified.length
    ? `${unverified.length} rendered graphic(s) not yet import-verified on this CapCut build (docs/mograph.md)` : 'rendered graphics verified or absent', null, null, { unseen: true });
  const unseen = graphics.filter(g => g.kind === 'text' || g.kind === 'endcard' || g.desc.startsWith('motion:')).length;
  add('unseen-layers', 'NOTE', unseen === 0, unseen ? `unseen: ${unseen} native text/compound layer(s) — qa cannot render them; check in CapCut` : 'qa can render every graphic', null, null, { unseen: true });
  add('b-roll-volume', 'WARN', !score.brollHot.length, score.brollHot.length ? `B-roll at full volume at ${score.brollHot.map(b => `${b.at}s`).join(', ')}` : 'B-roll audio is under the voice');
  add('music', 'WARN', score.music.present, score.music.present ? 'music bed present' : 'no music bed');
  if (score.crispness?.warnings?.length) add('crispness', 'WARN', false, `upscaled past ${score.crispness.warnAbove}×: ${score.crispness.warnings.map(w => `${w.at}s`).join(', ')}`);
  if (score.brollLint?.findings?.length) add('b-roll-lint', 'NOTE', false, `${score.brollLint.findings.length} picture change(s) inside a word or a movement: capcutctl finish --project NAME lists them`);

  return finaliseReport({
    verdict: 'PASS',
    project: projectDir ? projectName(projectDir) : null,
    profile: profile.name,
    duration: r2(end),
    failed: [],
    warned: [],
    noted: [],
    checks,
    metrics: { cuts: cuts.length, pictureChanges: changes.length, cameraMoves: moves.length, graphics: graphics.length,
      sfx: sfx.length, transitions: names.length, visualEvents: visual.length,
      eventsPer10s: end ? r2(visual.length / end * 10) : 0 },
    scope: 'Draft structure only. The gate cannot see pixels or hear the mix: check qa frames and a normal-speed watch with sound.',
  });
}

/**
 * Fold an export X-ray (capcutctl xray scan --project) into a gate report. The draft says what
 * was configured; the X-ray says what the export shows. Its FAIL verdicts block, its UNKNOWNs
 * warn (they must be named in the hand-off) except the usual ones, its NOTEs (proxy-only findings) are listed without
 * blocking, and what it could not check is listed, never passed.
 */
// X-ray verdicts that only warn in a scan but block a final export. A frozen frame is the picture
// stuck past maxStatic; one repeated frame (video.stutter) is only a note: on the 2026-10-11
// finals it was a single duplicate and a source frame-rate cadence, never visible as a freeze.
const PROMOTE = new Set(['video.opens_black', 'video.frozen']);
// True of almost every finished video and never acted on (156 to 177 of about 184 exports, Dec 2026): notes, not warnings.
const USUAL = new Set(['draft.visible_cuts', 'audio.clicks', 'video.stutter', 'captions.text_vs_draft', 'captions.text_vs_speech']);

const finalCheck = (id, ok, message) => ({ id, level: 'FAIL', ok, message, value: null, target: null });

/**
 * Voice-band loudness of a video, 10 ms steps, in dB: the clock for speech timing. Whisper says
 * WHICH words were said but stretches each word over the silence around it (a 0.8s late start
 * reads as a first word at 0.00s), so onsets, gaps and the cut are timed from energy.
 */
export function voiceEnvelope(video) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', video, '-map', '0:a:0', '-af', 'highpass=f=300,lowpass=f=3400',
    '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1 << 30, timeout: 120000 });
  if (r.status !== 0 || !r.stdout?.length) return null;
  const pcm = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2));
  const db = [];
  for (let i = 0; i + 160 <= pcm.length; i += 160) {
    let sum = 0;
    for (let k = i; k < i + 160; k++) sum += (pcm[k] / 32768) ** 2;
    db.push(Math.round(10 * Math.log10(sum / 160 + 1e-12) * 10) / 10);
  }
  return { step: 0.01, db };
}

// The first word: 250 ms, 80% of it within 12 dB of the speech level.
const ONSET_S = 0.25, ONSET_SHARE = 0.8, ONSET_DB = 12;

/**
 * Speech timing on the export: the first word by firstWordBy, no stretch of silence over
 * maxSpeechGap inside the speech, and no word still sounding at the cut into the ender. The
 * transcript must have words (proof there is speech); the envelope times them. Silence is
 * 20 dB under the speech level, so a music bed within 20 dB of the voice hides a pause.
 * `voice` is the last voice clip (lastVoice): after it nobody speaks, so words that Whisper hears in the
 * music do not count, and its own file says whether the last word is cut.
 */
export function speechGates(speech, { fin = {}, stop, enderAt = null, pauses = [], envelope = null, voice = null } = {}) {
  if (!speech) return [finalCheck('speech', false, 'no transcript of the export: re-run the X-ray with --speech')];
  const talkEnds = Math.min(stop, voice ? voice.end + 0.05 : Infinity);
  const words = (speech.words || []).filter(w => Number.isFinite(w.start) && w.start < talkEnds);
  if (!words.length) return [finalCheck('speech', false, 'the export transcript has no words')];
  if (!envelope?.db?.length) return [finalCheck('speech', false, 'cannot read the export audio to time the speech')];
  const firstBy = fin.firstWordBy ?? 0.5, maxGap = fin.maxSpeechGap ?? 0.7;
  const { step, db } = envelope;
  const at = t => Math.max(0, Math.min(db.length - 1, Math.round(t / step)));
  const inWords = words.flatMap(w => db.slice(at(w.start), at(w.end))).filter(v => v > -70).sort((x, y) => x - y);
  const level = inWords.length ? inWords[Math.floor(inWords.length * 0.75)] : -30;
  const voiced = db.map(v => v >= level - 20);
  const last = words.at(-1);
  const end = at(talkEnds);
  // Onset: the first sustained voice, a loud step that starts ONSET_S where at least
  // ONSET_SHARE of the steps are within ONSET_DB of the speech level. An opening whoosh (0.1s)
  // or a music bed (well under the voice) is not the first word; `voiced` stays for gaps and the cut.
  const loud = db.map(v => v >= level - ONSET_DB);
  const span = Math.max(1, Math.round(ONSET_S / step));
  let onset = null;
  for (let i = 0, count = loud.slice(0, span).filter(Boolean).length; i < end; i++) {
    if (i > 0) count += (loud[i + span - 1] ? 1 : 0) - (loud[i - 1] ? 1 : 0);
    if (loud[i] && count >= ONSET_SHARE * span) { onset = i * step; break; }
  }
  let lastVoiced = null;
  for (let i = end - 1; i >= 0; i--) if (voiced[i]) { lastVoiced = i; break; }
  const gaps = [];
  if (onset != null && lastVoiced != null) {
    for (let i = at(onset), from = null; i <= lastVoiced; i++) {
      if (!voiced[i]) { from ??= i; continue; }
      if (from != null) {
        const a = from * step, b = i * step;
        if (b - a > maxGap && !pauses.some(p => p >= a - 0.1 && p <= b + 0.1)) gaps.push({ t: r2(a), gap: r2(b - a) });
        from = null;
      }
    }
  }
  // Without the voice's own file only the mix is left. A finished word has decayed to room tone in the last 60 ms
  // (about 40 dB under the speech), a word cut open is within ~16 dB of it, but music under the end is loud too.
  const tail = db.slice(Math.max(0, end - 6), end);
  const mixIsLoud = tail.length > 0 && tail.reduce((x, y) => x + y, 0) / tail.length >= level - 22 && last.end >= stop - 0.3;
  const cut = voice?.clipped === true, listen = !cut && (voice?.clipped === false ? voice.open : mixIsLoud);
  const voiceEnd = r2(Math.min(stop, voice?.end ?? stop));
  return [
    finalCheck('first-word', onset != null && onset <= firstBy + 1e-6, onset == null ? 'no voice found before the ender'
      : `speech starts at ${r2(onset)}s (by ${firstBy}s; first word "${words[0].word}")`),
    finalCheck('speech-gaps', !gaps.length, gaps.length
      ? `${gaps.length} silence(s) over ${maxGap}s inside the speech at ${gaps.slice(0, 5).map(g => `${g.t}s (${g.gap}s)`).join(', ')}: tighten, or declare a deliberate pause with --pause SECONDS`
      : `no silence over ${maxGap}s inside the speech`),
    { ...finalCheck('last-word', !cut && !listen, cut ? `${voiceEnd}s: the last word ("${last.word}") is cut open: let the voice clip run longer`
      : listen ? `${voiceEnd}s: it is still loud where the voice ends ("${last.word}"): listen to the last second` : `the last word ("${last.word}") is whole`),
    level: listen ? 'WARN' : 'FAIL' },
  ];
}

const ratio = text => { const [a, b] = String(text || '').split('/').map(Number); return b ? a / b : a; };
// Under this rate the X-ray scanned a proxy (xray.py RESOLUTION_S), not the delivery file.
const FULL_RATE_FPS = 24;

/** The delivery file: canvas size and frame rate, an audio stream, and no silence before the ender. */
export function deliveryGates(xray, { profile, fin = {}, stop }) {
  const v = xray.info?.video || {};
  const want = profile.canvas;
  const fps = ratio(v.avg_frame_rate || v.r_frame_rate);
  const format = finalCheck('export-format', Number(v.width) === want.width && Number(v.height) === want.height && Math.abs(fps - want.fps) < 0.02,
    `${v.width}x${v.height} at ${r2(fps)} fps (want ${want.width}x${want.height} at ${want.fps})`);
  if (!format.ok && fps > 0 && fps < FULL_RATE_FPS) {
    format.level = 'NOTE';
    format.message += '; proxy-only, verify on the full-rate export';
  }
  const out = [format];
  const audio = xray.audio || {};
  if (!audio.present) return [...out, finalCheck('export-audio', false, 'the export has no audio stream')];
  // A dropout is silence with sound after it; silence that runs into the (silent) ender is the ending.
  const drops = (audio.findings || []).filter(f => f.kind === 'silence' && f.where !== 'end' && f.t + f.dur_s < stop - 0.05)
    .filter(f => f.where === 'inside' || f.dur_s > (fin.firstWordBy ?? 0.5));
  return [...out, finalCheck('export-audio', !drops.length, drops.length
    ? `audio drops to silence before the ender at ${drops.slice(0, 4).map(f => `${f.t}s (${f.dur_s}s)`).join(', ')}`
    : 'sound all the way to the ender')];
}

/**
 * Loudness on the export: integrated within final.loudnessTolerance of the target (-14 ±2.5 by
 * Suheil's call, 2026-10-11: platforms normalise, and the finals sit at -15.4 to -16.3 that
 * `loudness` cannot lift without breaking the peak ceiling), and no sudden steps — short-term
 * loudness (3s window) moving more than maxLoudnessJump LU in 1s.
 */
export function loudnessJumps(xray, { profile = null, fin = {}, stop }) {
  const out = [];
  const il = xray.audio?.loudness?.integrated_lufs;
  const target = profile?.sound?.loudnessTarget ?? -14, tol = fin.loudnessTolerance ?? 2.5;
  out.push(finalCheck('export-loudness', il != null && Math.abs(il - target) <= tol,
    `${il ?? '?'} LUFS integrated (target ${target} ±${tol} LU)${il != null && Math.abs(il - target) > tol ? ': capcutctl loudness --project NAME, then re-export' : ''}`));
  const limit = fin.maxLoudnessJump ?? 6;
  const series = (xray.audio?.loudness?.momentary || []).filter(([t, , st]) => t < stop && st != null && st > -40);
  const at = new Map(series.map(([t, , st]) => [Math.round(t * 10), st]));
  const jumps = [];
  for (const [t, , st] of series) {
    const before = at.get(Math.round(t * 10) - 10);
    if (before != null && Math.abs(st - before) > limit && !(jumps.length && t - jumps.at(-1).t <= 1)) jumps.push({ t: r2(t), lu: r2(st - before) });
  }
  return [...out, finalCheck('loudness-jumps', !jumps.length, jumps.length
    ? `short-term loudness steps over ${limit} LU in 1s at ${jumps.slice(0, 4).map(j => `${j.t}s (${j.lu > 0 ? '+' : ''}${j.lu} LU)`).join(', ')}`
    : 'no sudden loudness steps')];
}

/**
 * The final-export checks the X-ray measures but does not judge. Pure, so tests feed it numbers.
 * `enderAt` is where the follow ender starts (speech and sound rules stop there); `pauses` are
 * timeline seconds of deliberate pauses the editor declared; `voice` is the last voice clip (lastVoice).
 */
export function exportGates(xray, speech, { profile = loadProfile(), enderAt = null, pauses = [], envelope = null, voice = null } = {}) {
  const fin = profile.final || {};
  const stop = enderAt ?? (Number(xray.info?.format?.duration) || 0);
  return [
    ...deliveryGates(xray, { profile, fin, stop }),
    ...(xray.audio?.present ? loudnessJumps(xray, { profile, fin, stop }) : []),
    ...speechGates(speech, { fin, stop, enderAt, pauses, envelope, voice }),
  ];
}

/** The X-ray measured the export: its numbers replace what the draft could only guess. */
function settle(report, xray, { profile, draft, projectDir }) {
  // A picture that stands still from the first frame, in seconds. (A picture stuck later on is video.frozen's.)
  const opening = (xray.video?.static || []).find(([from]) => from <= 1);
  const stillFor = opening ? r2((opening[1] + 1) / (xray.fps || 30)) : 0;
  for (const c of report.checks.filter(row => row.unseen && !row.ok)) {
    c.ok = true;
    if (c.id === 'hook' && stillFor >= c.target) Object.assign(c, { ok: false, level: 'FAIL', message: `the export stands still for its first ${stillFor}s: open on movement` });
    else c.message += ' — seen in the export X-ray';
  }
  const faces = (xray.verdicts || []).find(v => v.property === 'layout.caption_over_face');
  const sawFaces = faces?.verdict === 'PASS' && (xray.text?.captions || []).some(c => c.faces?.length);
  const guess = report.checks.findIndex(c => c.id === 'caption-face' && !c.ok);
  if (profile && draft && sawFaces && guess >= 0) report.checks[guess] = captionFaceCheck(draft, S(contentEndUs(draft, projectDir)), { projectDir, movingOnly: true });
}

export function foldXray(report, xrayDir, projectDir, { profile = null, draft = null, pauses = [] } = {}) {
  const file = path.join(path.resolve(xrayDir), 'xray.json');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    report.checks.push({ id: 'xray', level: 'FAIL', ok: false, message: `cannot read ${file}: ${error.message}`, value: null, target: null });
    return finaliseReport(report);
  }
  const add = (id, level, ok, message) => report.checks.push({ id, level, ok, message, value: null, target: null });
  const draftPath = doc.draft?.draft_path;
  if (!doc.draft) add('xray-draft', 'WARN', false, 'the X-ray was scanned without --project; it cannot be tied to this draft');
  else if (projectDir && path.resolve(doc.draft.project) !== path.resolve(projectDir)) {
    add('xray-draft', 'FAIL', false, `the X-ray is of another project (${path.basename(doc.draft.project)})`);
  } else if (draftPath && fs.existsSync(draftPath) && fs.statSync(draftPath).mtimeMs * 1e6 > (doc.export?.mtime_ns || 0)) {
    add('xray-draft', 'WARN', false, 'the draft was saved after the exported video; re-export if anything changed');
  } else add('xray-draft', 'WARN', true, 'X-ray is of this draft\'s export');
  const notChecked = [];
  for (const v of doc.verdicts || []) {
    if (v.verdict === 'NOT CHECKED') { notChecked.push(v.property); continue; }
    if (v.verdict === 'NOTE') { add(`xray:${v.property}`, 'NOTE', false, v.detail); continue; }
    if (profile && v.property === 'audio.loudness') continue;   // export-loudness judges it, by final.loudnessTolerance
    add(`xray:${v.property}`, v.verdict === 'FAIL' || (profile && PROMOTE.has(v.property)) ? 'FAIL' : USUAL.has(v.property) ? 'NOTE' : 'WARN', v.verdict === 'PASS', v.detail);
  }
  // Final-export gates: only when the caller holds the profile (gate --xray, export).
  if (profile) {
    let speech = null;
    try { speech = JSON.parse(fs.readFileSync(path.join(path.resolve(xrayDir), 'speech.json'), 'utf8')); } catch { /* checked below */ }
    const end = draft ? S(contentEndUs(draft, projectDir)) : null;
    const ender = draft && end ? endingCard(draft, end) : null;
    const video = doc.export?.path;
    const envelope = video && fs.existsSync(video) ? voiceEnvelope(video) : null;
    const voice = draft && end ? lastVoice(draft, { projectDir, stop: ender?.t ?? end }) : null;
    report.checks.push(...exportGates(doc, speech, { profile, enderAt: ender?.t ?? null, pauses, envelope, voice }));
  }
  // An export that is older than the draft shows another edit: it settles nothing.
  if (report.checks.find(c => c.id === 'xray-draft').ok) settle(report, doc, { profile, draft, projectDir });
  report.xray = { dir: path.resolve(xrayDir), export: doc.export?.path, sha256: doc.export?.sha256, notChecked };
  report.scope = `Draft structure plus the export X-ray (every frame and sample measured). Not checked: ${notChecked.join(', ') || 'nothing'}.`;
  return finaliseReport(report);
}

/**
 * A CapCut save stripped capcutctl metadata the reader put back from the ledger (loadWorkingDoc):
 * the gate judged the restored copy, and `doctor --fix` writes the keys back to the draft.
 */
export function noteRestoredMeta(report, restored) {
  const n = Array.isArray(restored) ? restored.length : Number(restored) || 0;
  if (!n) return report;
  report.checks.push({ id: 'meta-restored', level: 'NOTE', ok: false,
    message: `meta restored from ledger: ${n} keys; run doctor --fix`, value: n, target: null });
  return finaliseReport(report);
}

/**
 * The stages `build` could not run. A skipped loudness pass leaves an unmeasured, possibly
 * clipping mix (FAIL); a skipped layout, stress pass or logo art is a weaker edit (WARN).
 */
export function foldBuildStages(report, skipped) {
  if (!Array.isArray(skipped)) return report;
  const loud = skipped.some(s => s.stage === 'loudness');
  report.checks = report.checks.filter(c => c.id !== 'build-stages');
  report.checks.push({ id: 'build-stages', level: loud ? 'FAIL' : 'WARN', ok: !skipped.length,
    message: skipped.length
      ? `build skipped ${skipped.map(s => `${s.stage}${s.code ? ` (${s.code})` : ''}: ${s.reason}`).join('; ')}`
      : 'every build stage ran',
    value: skipped.length, target: null });
  return finaliseReport(report);
}

export function finaliseReport(report) {
  const failed = report.checks.filter(c => !c.ok && c.level === 'FAIL');
  const warned = report.checks.filter(c => !c.ok && c.level === 'WARN');
  report.failed = failed.map(c => c.id);
  report.warned = warned.map(c => c.id);
  report.noted = report.checks.filter(c => !c.ok && c.level === 'NOTE').map(c => c.id);
  report.verdict = failed.length ? 'FAIL' : warned.length ? 'WARN' : 'PASS';
  return report;
}

/** What an agent reads: the verdict, what is wrong, and what to look at. `--json` has every row. */
export function gateText(report) {
  const open = report.checks.filter(c => !c.ok);
  const count = (level, one, many) => { const n = open.filter(c => c.level === level).length; return n ? `${n} ${n === 1 ? one : many}` : null; };
  const profile = report.profile && typeof report.profile === 'object'
    ? `${report.profile.name}${report.profile.style ? `, style ${report.profile.style}` : ''}` : report.profile;
  const lines = [[`gate: ${report.verdict}`, count('FAIL', 'FAIL', 'FAILs'), count('WARN', 'warning', 'warnings'), count('NOTE', 'note', 'notes'),
    report.project && JSON.stringify(report.project), report.xray?.export && path.basename(report.xray.export), `${report.duration}s`, `profile ${profile}`].filter(Boolean).join(' · ')];
  for (const [level, mark] of [['FAIL', 'FAIL'], ['WARN', 'warn'], ['NOTE', 'note'], ['CHECK', 'eye ']]) {
    for (const c of open.filter(row => row.level === level)) {
      lines.push(`  ${mark} ${c.id.padEnd(24)} ${report.project ? c.message.replaceAll('--project NAME', () => `--project ${shq(report.project)}`) : c.message}`);
    }
  }
  const m = report.metrics;
  lines.push(`  ${report.checks.length - open.length} rows ok (--json lists them)`
    + (m ? ` · events ${m.visualEvents} (${m.eventsPer10s}/10s) · cuts ${m.cuts} · moves ${m.cameraMoves} · graphics ${m.graphics} · sfx ${m.sfx} · transitions ${m.transitions}` : ''));
  lines.push(`  ${report.scope}`);
  if (report.rulebook) lines.push(`  ${report.rulebook.file ? `rulebook: ${report.rulebook.file} (${report.rulebook.stage})` : report.rulebook.note}`);
  return lines.join('\n');
}

/** Persist the last verdict beside the draft, so the hand-off can quote it. */
export function writeGateRecord(projectDir, report) {
  if (!projectDir) return null;
  const dir = path.join(projectDir, '.capcutctl');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'gate.json');
  fs.writeFileSync(file, `${JSON.stringify({ ...report, at: new Date().toISOString() }, null, 2)}\n`);
  return file;
}

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  CapcutError, clone, seededId, loadPreset, allSegments, selectSegments, localizeMedia,
  isLocalMedia, isCapCutCachePath, PRESET_PARK_GAP_US, contentEndUs, endWithFile, maxSegmentEndUs,
  segmentsReferencing, privateMaterial, placeBetween,
} from './core.mjs';
import { insertOverlayTrack, renumberTracks, recordMediaProvenance, sourceTakeId } from './layouts.mjs';
import { assertOrigin, neutralVideoMaterial, stampOrigin } from './origin.mjs';
import { rescaleKeyframes } from './pace.mjs';
import { principalTrack } from './polish.mjs';
import { applyFreeCurve, FREE_CURVE_HANDLES } from './easing.mjs';
import { profileValue } from './profile.mjs';

const US = s => {
  const value = Math.round(s * 1e6);
  if (!Number.isSafeInteger(value)) throw new CapcutError('Time must be finite and fit microsecond precision.', { code: 'BAD_TIME', exitCode: 2 });
  return value;
};
const S = us => us / 1e6;
const r3 = n => Math.round(n * 1000) / 1000;

// Extras a newly placed clip must NEVER inherit from the segment it is modelled on.
// `transitions` belongs here: a transition is a property of the ORIGINAL cut, not of the clip.
// Cloning one onto a fresh B-roll clip puts it at the end of an overlay with no clip after it,
// which CapCut silently drops on load and `doctor` rejects as TRANSITION_ORPHANED — every `add`
// against a project that had already been polished rolled back. `polish` owns transitions; it
// clears and rebuilds them all on the finish pass, so there is nothing to preserve here.
const LOOK_KINDS = new Set([
  'common_mask', 'video_effects', 'material_animations',
  'filters', 'adjusts', 'effects', 'chromas', 'hsl', 'transitions'
]);

let SEED = null;
const mint = key => seededId(SEED, key);

/**
 * A fresh `new --blank` project has no video segment at all, so the bundled skeleton's
 * harvested templates stand in (the same ones `new --blank --media` builds its scenes from).
 * Without them the first `add` on a blank project died NO_TEMPLATE.
 */
function blankTemplate(key) {
  try { return loadPreset('blank-draft')?.[key] || null; } catch { return null; }
}

function pickSegmentTemplate(doc) {
  const all = (doc.tracks || []).filter(t => t.type === 'video').flatMap(t => t.segments || []);
  if (!all.length) {
    const skeleton = blankTemplate('segmentTemplate');
    if (skeleton) return clone(skeleton);
    throw new CapcutError('clip.add: project has no video segment to model on.', { code: 'NO_TEMPLATE', exitCode: 2 });
  }
  const kind = new Map();
  for (const [k, v] of Object.entries(doc.materials || {})) {
    if (Array.isArray(v)) for (const m of v) if (m?.id) kind.set(m.id, k);
  }
  const clean = s => !(s.extra_material_refs || []).some(r => LOOK_KINDS.has(kind.get(r)));
  const plain = s => s.enable_video_mask === false && s.clip?.scale?.x === 1 && !s.clip?.transform?.x && !s.clip?.transform?.y;
  return all.find(s => plain(s) && clean(s)) || all.find(clean) || all[0];
}

function cloneExtras(doc, template, segmentId) {
  const kind = new Map();
  for (const [k, v] of Object.entries(doc.materials || {})) {
    if (Array.isArray(v)) for (const m of v) if (m?.id) kind.set(m.id, k);
  }
  const refs = [];
  // Key the minted id by the SOURCE ref, not just its kind: a template segment carrying two
  // extras of the same kind (two canvases, say) otherwise minted the same id twice and the
  // whole transaction died on CONFLICTING_MATERIAL_ID.
  for (const [i, ref] of (template.extra_material_refs || []).entries()) {
    const k = kind.get(ref);
    if (!k || LOOK_KINDS.has(k)) continue;
    const found = (doc.materials[k] || []).find(m => m.id === ref);
    if (!found) continue;
    const copied = clone(found);
    copied.id = mint(`extra:${k}:${i}:${ref}:${segmentId}`);
    if (copied.bind_segment_id) copied.bind_segment_id = segmentId;
    doc.materials[k].push(copied);
    refs.push(copied.id);
  }
  return refs;
}

/**
 * Mirror a segment's speed onto its speed MATERIAL. `pace` (src/pace.mjs currentSpeed) reads
 * the material first, so a segment whose material still says 1x reads as un-ramped no matter
 * what its timeranges say. Same shape setSpeed writes.
 */
function setSpeedMaterial(doc, segment, speed) {
  for (const ref of [...(segment.extra_material_refs || [])]) {
    const isSpeed = Object.values(doc.materials || {})
      .some(values => Array.isArray(values) && values.some(x => x?.id === ref && x.type === 'speed'));
    if (!isSpeed) continue;
    // A speed shared with another clip is cloned for this one; identical copies are all written.
    const records = privateMaterial(doc, segment, ref, { seed: SEED, seedKey: `speed:${segment.id}:${ref}` });
    for (const m of records) { m.speed = speed; m.mode = 0; m.curve_speed = null; }
    return records[0] || null;
  }
  if (speed === 1) return null;
  // A blank project's template carries no speed material, and CapCut 9.4.0 resets a
  // segment-only speed to 1x when it opens the draft (same rule as pace.mjs setSpeed).
  const id = seededId(segment.id, 'speed');
  doc.materials.speeds ||= [];
  let made = doc.materials.speeds.find(m => m.id === id);
  if (!made) { made = { id, type: 'speed' }; doc.materials.speeds.push(made); }
  segment.extra_material_refs = [...(segment.extra_material_refs || []), id];
  made.speed = speed; made.mode = 0; made.curve_speed = null;
  return made;
}

function overlaps(a0, a1, b0, b1) {
  return a0 < b1 && b0 < a1;
}

/** The place of a clip on its track (see placeBetween), or a refusal that names what is in the way. */
function roomFor(doc, track, startUs, durUs, { except = null, label = 'clip.add', fps = doc.fps } = {}) {
  const { hit, ...room } = placeBetween(track.segments, startUs, durUs, { fps, except });
  if (!hit) return room;
  const span = t => `${r3(S(t.start))}-${r3(S(t.start + t.duration))}s`;
  throw new CapcutError(`${label}: ${span({ start: startUs, duration: durUs })} overlaps ${hit.id} (${span(hit.target_timerange)}) `
    + `on track "${track.name || track.id}".`, { code: 'CLIP_OVERLAP', exitCode: 2 });
}

const ADD_PLACES = new Set(['top', 'under-face']);
// Same lane names mograph-place.mjs and captions.mjs write (not imported: mograph-place imports this file).
const isGraphicsLane = t => /^mograph-\d+$/.test(t?.name || '') || (t?.name || '').startsWith('captions:');

function principalIndex(doc) {
  try { return principalTrack(doc).index; }
  catch (error) { if (error.code !== 'NO_PRINCIPAL_TRACK') throw error; return null; }
}

/**
 * Name creates/reuses a named overlay below the principal. A number uses that index and never creates.
 * `place: 'top'` creates the track ABOVE the principal instead, below the first mograph/caption
 * lane over it (or at the top of the stack); `place: 'under-face'` is the default, made explicit.
 * With a place given, an existing track on the other side of the face is refused, not reused.
 */
export function resolveAddTrack(doc, trackSpec, { place = null } = {}) {
  if (trackSpec == null || trackSpec === '') {
    throw new CapcutError('clip.add requires --track NAME (creates/reuses) or --track N (existing index).', { code: 'TRACK_REQUIRED', exitCode: 2 });
  }
  if (place != null && !ADD_PLACES.has(place)) {
    throw new CapcutError(`clip.add: --layer must be top or under-face, not "${place}".`, { code: 'BAD_LAYER', exitCode: 2 });
  }
  const principal = place != null ? principalIndex(doc) : null;
  const checkPlacement = (index, label) => {
    if (place == null || principal == null || index === principal) return;
    const above = index > principal;
    if ((place === 'top') !== above) {
      throw new CapcutError(
        `clip.add: track ${label} sits ${above ? 'above' : 'under'} the face, but --layer ${place} asks for `
        + `${place === 'top' ? 'above' : 'under'} it. Name a new track, or drop --layer to reuse this one.`,
        { code: 'TRACK_PLACEMENT', exitCode: 2 });
    }
  };
  if (/^\d+$/.test(String(trackSpec))) {
    const index = Number(trackSpec);
    const track = doc.tracks[index];
    if (!track || track.type !== 'video') {
      throw new CapcutError(`clip.add: no video track at index ${index}. Numeric --track never creates a track.`, { code: 'TRACK_MISSING', exitCode: 2 });
    }
    if (track.flag === 0) {
      throw new CapcutError('clip.add: track 0 is the main/cover track and stays empty.', { code: 'MAIN_TRACK', exitCode: 2 });
    }
    checkPlacement(index, String(index));
    return { track, index, created: false };
  }
  const name = String(trackSpec);
  const existing = doc.tracks.find(t => t.type === 'video' && t.name === name);
  if (existing) {
    const index = doc.tracks.indexOf(existing);
    checkPlacement(index, `"${name}"`);
    return { track: existing, index, created: false };
  }
  let insertAt = 1;
  if (place === 'top') {
    const above = principal == null ? -1 : principal;
    const lane = doc.tracks.findIndex((t, i) => i > above && isGraphicsLane(t));
    insertAt = Math.max(1, lane >= 0 ? lane : doc.tracks.length);
  } else {
    try { insertAt = principalTrack(doc).index; }
    catch { insertAt = Math.max(1, doc.tracks.findIndex(t => t.type === 'video' && t.flag === 2)); if (insertAt < 1) insertAt = 1; }
  }
  const track = insertOverlayTrack(doc, insertAt, mint(`track:${name}`));
  track.name = name;
  if (track.flag === 0) track.flag = 2;
  return { track, index: insertAt, created: true };
}

/**
 * Slide the preserved endcard so a clip can extend past it, and report the new window.
 *
 * Two rules learned the hard way:
 *  - The window must be measured from where the endcard is NOW, not from created.json every
 *    time. Per-op state meant two `add`s in one spec each measured from the original start,
 *    so the second re-slid everything the first had already moved — usually a hard rollback
 *    on SEGMENT_AFTER_END, and a silently stale created.json when it did not roll back.
 *  - A clip that STARTS inside the endcard is not a reason to move the endcard. Sliding on
 *    that grew the project without bound: nudging a clip inside the window by 1ms pushed the
 *    endcard 1ms further, every time.
 *
 * Deltas are computed on the first document pass and replayed on the second, so both mirrors
 * move identically. created.json is written only after the transaction commits, so a dry-run
 * or a rollback cannot leave a stale window.
 */
function slideState(projectDir, shared) {
  if (!shared.preserved) {
    const file = projectDir ? path.join(projectDir, '.capcutctl', 'created.json') : null;
    let created = null;
    if (file) try { created = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { created = null; }
    shared.preserved = { file, created, window: created?.preserved || null, total: 0 };
  }
  return shared.preserved;
}

function slidePreserved(doc, context, clipEndUs, op = {}, { wasAtUs = null } = {}) {
  const state = slideState(context.projectDir, context.shared || (context.shared = {}));
  const extend = () => {
    const was = doc.duration || 0;
    if (clipEndUs > was) doc.duration = clipEndUs;
    return { extended: clipEndUs > was, preserved: state.window, slid: 0 };
  };
  if (!state.window) return extend();

  // Replay this op's own decision on the second document pass.
  if (op.__slide === undefined) {
    const start = state.window.start + state.total;
    if (clipEndUs <= start) op.__slide = 0;
    // Moving content up against the endcard pushes it — that is the documented workflow.
    // Nudging a clip that ALREADY sat inside the endcard must not: measuring the push from
    // the window start meant every 1ms nudge grew the project by another 1ms, forever.
    else if (wasAtUs != null && wasAtUs >= start) {
      throw new CapcutError(
        `that clip already sits inside the endcard (${r3(S(start))}s onward), so moving it `
        + 'will not push the endcard again. Move the endcard yourself, or work before it.',
        { code: 'INSIDE_ENDCARD', exitCode: 2 });
    } else op.__slide = clipEndUs - start;
    op.__slideFrom = start;                 // where the endcard stood for THIS op
    state.total += op.__slide;
    state.next = { start: state.window.start + state.total, end: state.window.end + state.total };
  }

  const delta = op.__slide;
  if (!delta) return extend();
  const from = op.__slideFrom;
  for (const { segment } of allSegments(doc)) {
    if (segment.target_timerange?.start >= from) {
      segment.target_timerange.start += delta;
      if (segment.render_timerange?.duration) segment.render_timerange.start = (segment.render_timerange.start || 0) + delta;
    }
  }
  doc.duration = Math.max(doc.duration || 0, clipEndUs, state.next.end);
  return { extended: true, preserved: state.next, slid: delta };
}

/**
 * Push the cloned Preset 3 leftover past a gap after the talking head.
 * Do not delete it — it is a parts bin (copy attributes). It is not the video's ending.
 * Idempotent: no-op if already parked far enough.
 */
export function parkPresetLeftover(doc, context = {}, op = {}) {
  const projectDir = context.projectDir;
  if (!projectDir) return { slid: 0 };
  const state = slideState(projectDir, context.shared || (context.shared = {}));
  if (!state.window?.start) return { slid: 0 };
  if (op.__park === undefined) {
    const contentEnd = contentEndUs(doc, projectDir);
    const desired = contentEnd + PRESET_PARK_GAP_US;
    const from = state.window.start + (state.total || 0);
    op.__park = from >= desired - 1000 ? 0 : desired - from;
    op.__parkFrom = from;
    if (op.__park) {
      state.total = (state.total || 0) + op.__park;
      state.next = { start: state.window.start + state.total, end: (state.window.end || state.window.start) + state.total };
      state.contentEnd = contentEnd;
    }
  }
  const delta = op.__park;
  if (!delta) return { slid: 0, preserved: state.window };
  const from = op.__parkFrom;
  for (const t of doc.tracks || []) {
    for (const s of t.segments || []) {
      if ((s.target_timerange?.start || 0) >= from) {
        s.target_timerange.start += delta;
        if (s.render_timerange?.duration) s.render_timerange.start = (s.render_timerange.start || 0) + delta;
      }
    }
  }
  // `state.next.end` is only where created.json SAYS the leftover ends. The parts bin is
  // there to be rearranged in CapCut, so a leftover segment can legitimately end past that
  // recorded window — and shifting it by `delta` then put it beyond doc.duration, which
  // post-write validation rejects as SEGMENT_AFTER_END and rolls the whole wrap/zoom
  // transaction back. Measure what is actually on the timeline instead.
  const end = Math.max(state.next.end, maxSegmentEndUs(doc));
  doc.duration = Math.max(doc.duration || 0, end);
  return { slid: delta, preserved: state.next };
}

/** Read off real drafts (a video overlay and an audio clip). Not invented. */
const AUDIO_FADE_TEMPLATE = {
  type: 'audio_fade',
  fade_type: 0,
  fade_in_duration: 0,
  fade_out_duration: 0
};

// Stills are CapCut `photo` materials, never `video` (measured on real drafts).
const STILL_EXT = /\.(jpe?g|png|webp|bmp)$/i;

function ensureMaterial(doc, op, context) {
  const mediaPath = path.resolve(op.media);
  const kind = STILL_EXT.test(mediaPath) ? 'photo' : 'video';
  const existing = (doc.materials?.videos || []).find(m => m.path === mediaPath && m.type === kind);
  if (existing && !op.forceNewMaterial) return existing;
  const tpl = (doc.materials?.videos || []).find(m => m.type === 'video')
    || blankTemplate('videoMaterialTemplate') || { type: 'video', crop_scale: 1 };
  const material = neutralVideoMaterial(tpl);
  material.id = op.materialId || mint(`mat:${path.basename(mediaPath)}`);
  material.path = mediaPath;
  material.material_name = path.basename(mediaPath);
  material.local_material_id = '';
  material.type = kind;
  material.width = op.width || tpl.width;
  material.height = op.height || tpl.height;
  material.duration = op.mediaDuration != null ? op.mediaDuration : (tpl.duration || 0);
  (doc.materials.videos ||= []).push(material);
  return material;
}

export function annotateMediaSource(material, segment, originalPath, localizedPath, context, origin = null) {
  if (!material || !originalPath) return null;
  const original = path.resolve(originalPath);
  const localized = localizedPath ? path.resolve(localizedPath) : path.resolve(material.path || original);
  const takeId = sourceTakeId(original);
  // These fields are intentionally redundant with media-map.json: they survive a project
  // copy even when a sidecar is omitted, and let polish associate RL2 events per take.
  material.source_take_id = takeId;
  material.source_path = original;
  if (localized !== original) material.original_path = original;
  else delete material.original_path;
  if (segment) segment.source_take_id = takeId;
  if (localized !== original || origin?.kind === 'derived') {
    recordMediaProvenance(context, {
      materialId: material.id,
      originalPath: original,
      localizedPath: localized,
      sourceTakeId: takeId,
      // The origin contract's verdict travels with the provenance: `doctor` reads it to tell a
      // generated graphic (no original exists, nothing to relink) apart from a baked crop.
      origin: origin?.kind || null,
      derivedFromPath: origin?.derivedFrom || null,
      derivedFromOffset: origin?.derivedOffset ?? null,
    });
  }
  return takeId;
}

/**
 * Place a clip on a named overlay. Never invents CapCut structure — clones a
 * plain segment already in the draft. Overlap is refused here (TRACK_OVERLAP
 * is only a doctor warning). Extending past duration slides the preserved
 * endcard and rewrites created.json.
 */
export function opClipAdd(doc, op, context = {}) {
  SEED = op.__seed || null;
  if (!op.media) throw new CapcutError('clip.add requires media.', { code: 'NO_MEDIA', exitCode: 2 });
  // applySpec reuses the operation object for root and active-timeline passes. Preserve the
  // caller's source before the first pass replaces `op.media` with its localized destination.
  const originalMedia = path.resolve(op.__sourceMedia || op.media);
  op.__sourceMedia ||= originalMedia;
  const askedUs = US(op.duration);
  if (!(askedUs > 0)) throw new CapcutError('clip.add: --dur must be positive.', { code: 'BAD_TIME', exitCode: 2 });
  // Before anything is copied: is this media the human can still reframe, from a source they
  // can still find? Runs on the caller's source, not the localized destination.
  const cc = doc.canvas_config || {};
  const origin = assertOrigin({
    file: originalMedia, width: op.width, height: op.height,
    canvas: [cc.width || 1080, cc.height || 1920], label: 'clip.add',
    projectDir: context.projectDir || null,
    generated: op.generated === true, derivedFrom: op.derivedFrom || null,
    derivedOffset: op.derivedOffset, allowEphemeral: op.allowEphemeral === true,
  });

  // Default the source window to the START of the media. It used to default to `at`, so
  // `add --at 30` silently began 30s into a file the user had just picked — and refused
  // outright for any media shorter than the timeline position.
  const srcStart = op.src != null ? US(op.src) : 0;
  // --cover wins over --src-dur only when --src-dur was not given; both silently applied
  // before, with cover overwriting an explicit window.
  if (op.cover && op.srcDur != null) {
    throw new CapcutError('clip.add: pass --cover or --src-dur, not both.', { code: 'BAD_SOURCE_WINDOW', exitCode: 2 });
  }
  let srcDur = op.srcDur != null ? US(op.srcDur)
    : op.cover ? US(op.cover[1] - op.cover[0])
    : askedUs;
  const speed = srcDur / askedUs;

  const dest = resolveAddTrack(doc, op.track, { place: op.layer ?? null });
  if (dest.track.flag === 0) {
    throw new CapcutError('clip.add: will not place on the main/cover track.', { code: 'MAIN_TRACK', exitCode: 2 });
  }
  const { start: atUs, duration: durUs } = roomFor(doc, dest.track, US(op.at), askedUs);
  srcDur = Math.round(durUs * speed);

  if (op.localize && context.projectDir) {
    op.media = localizeMedia(context.projectDir, path.resolve(op.media), undefined, { dryRun: context.dryRun });
  }

  const slid = slidePreserved(doc, context, atUs + durUs, op);
  if (atUs + durUs > (doc.duration || 0) + 1) doc.duration = atUs + durUs;

  const material = stampOrigin(ensureMaterial(doc, op, context), origin);
  srcDur = endWithFile(srcStart, srcDur, material.duration);
  if (Number.isFinite(material.duration) && srcStart + srcDur > material.duration + 1) {
    throw new CapcutError(
      `clip.add: source ${r3(S(srcStart))}-${r3(S(srcStart + srcDur))}s exceeds media duration ${r3(S(material.duration))}s`
      + ` (at most ${Math.floor(S(material.duration - srcStart) * 1000) / 1000}s from ${r3(S(srcStart))}s on).`,
      { code: 'SOURCE_AFTER_END', exitCode: 2 });
  }

  const template = pickSegmentTemplate(doc);
  const segment = clone(template);
  segment.id = op.id || mint('seg:add');
  segment.material_id = material.id;
  segment.target_timerange = { start: atUs, duration: durUs };
  segment.source_timerange = { start: srcStart, duration: srcDur };
  segment.clip = { scale: { x: 1, y: 1 }, rotation: 0, transform: { x: 0, y: 0 }, flip: { horizontal: false, vertical: false }, alpha: 1 };
  segment.enable_video_mask = false;
  segment.volume = op.volume == null ? 1 : Number(op.volume);
  segment.speed = speed;
  // Keep the template's stacking rather than pinning every add to 2, which gave several
  // adds colliding render indices.
  if (!Number.isFinite(segment.render_index)) segment.render_index = 2;
  segment.desc = op.desc || '';
  segment.keyframe_refs = [];
  segment.common_keyframes = [];
  segment.extra_material_refs = cloneExtras(doc, template, segment.id);
  // AFTER cloneExtras, never before: until that line `segment.extra_material_refs` still holds
  // the TEMPLATE's ids, so setting the speed there wrote through to the template's own material
  // and left this clip on whatever the template happened to say.
  // `pace` reads the material first and only falls back to the segment, so a clip whose
  // material still says 1x reports as un-ramped forever.
  setSpeedMaterial(doc, segment, speed);
  annotateMediaSource(material, segment, originalMedia, material.path, context, origin);
  dest.track.segments = dest.track.segments || [];
  dest.track.segments.push(segment);
  dest.track.segments.sort((a, b) => (a.target_timerange?.start || 0) - (b.target_timerange?.start || 0));
  renumberTracks(doc);                      // also sets track_render_index on every segment
  const hidden = hiddenUnderPrincipal(doc, dest.track, atUs, durUs);

  return {
    changed: 1,
    id: segment.id,
    track: dest.track.name || dest.index,
    trackIndex: dest.index,
    createdTrack: dest.created,
    at: r3(S(atUs)),
    duration: r3(S(durUs)),
    source: [r3(S(srcStart)), r3(S(srcStart + srcDur))],
    speed: r3(speed),
    origin: origin.kind,
    extended: slid.extended,
    preserved: slid.preserved ? { start: r3(S(slid.preserved.start)), end: r3(S(slid.preserved.end)) } : null,
    ...(hidden ? { underPrincipal: true, hint: 'run capcutctl layout auto' } : {}),
  };
}

/**
 * Does a full-frame, unmasked talking head cover this new clip? `add` puts new tracks under
 * the face on purpose (the layout commands then open a window onto them), so until a layout
 * runs the clip is on the timeline but invisible.
 */
function hiddenUnderPrincipal(doc, track, atUs, durUs) {
  const principal = principalIndex(doc);
  if (principal == null || doc.tracks.indexOf(track) >= principal) return false;
  const W = doc.canvas_config?.width || 1080, H = doc.canvas_config?.height || 1920;
  const masks = new Set((doc.materials?.common_mask || []).map(m => m.id));
  return (doc.tracks[principal].segments || []).some(s => {
    const t = s.target_timerange;
    if (!t || !overlaps(atUs, atUs + durUs, t.start, t.start + t.duration)) return false;
    if (s.enable_video_mask !== false && (s.extra_material_refs || []).some(id => masks.has(id))) return false;
    const c = s.clip || {};
    if ((c.alpha ?? 1) <= 0 || c.rotation) return false;
    const sx = c.scale?.x ?? 1, sy = c.scale?.y ?? sx;
    const m = (doc.materials?.videos || []).find(v => v.id === s.material_id);
    const fit = m?.width > 0 && m?.height > 0 ? Math.min(W / m.width, H / m.height) : null;
    const halfW = fit ? m.width * fit * sx / 2 : W * sx / 2, halfH = fit ? m.height * fit * sy / 2 : H * sy / 2;
    const cx = W / 2 + (c.transform?.x ?? 0) * W / 2, cy = H / 2 - (c.transform?.y ?? 0) * H / 2;
    return cx - halfW <= 1 && cx + halfW >= W - 1 && cy - halfH <= 1 && cy + halfH >= H - 1;
  });
}

/** Relink this segment's material (or a clone of it if shared) without wiping keyframes. */
export function opReplaceMedia(doc, op, context = {}) {
  SEED = op.__seed || null;
  if (!op.path) throw new CapcutError('replace.media requires path.', { code: 'NO_MEDIA', exitCode: 2 });
  // The same operation is applied to root and active-timeline documents. Keep the original
  // source before the first pass replaces `op.path` with its localized destination.
  const originalPath = path.resolve(op.__sourcePath || op.path);
  op.__sourcePath ||= originalPath;
  const found = selectSegments(doc, op.selector || {});
  if (!found.length) throw new CapcutError(`replace.media: no segment matched ${JSON.stringify(op.selector)}.`, { code: 'SELECTOR_EMPTY' });
  // Silently relinking found[0] meant an ambiguous selector swapped one clip's media and left
  // the rest — the same trap `requireMatches` guards the generic ops against.
  if (found.length > 1 && op.all !== true) {
    throw new CapcutError(
      `replace.media: selector matched ${found.length} segments; pass a unique id or "all": true.`,
      { code: 'SELECTOR_AMBIGUOUS', exitCode: 2 });
  }
  if (found.length > 1) {
    const replacements = found.map(({ segment }) => opReplaceMedia(doc,
      { ...op, selector: { id: segment.id }, all: false }, context));
    return { changed: replacements.length, replacements };
  }
  const entry = found[0];
  const seg = entry.segment;
  const old = (doc.materials?.videos || []).find(m => m.id === seg.material_id);
  if (!old) throw new CapcutError(`replace.media: segment ${seg.id} has no video material.`, { code: 'MISSING_MATERIAL_REF' });
  // Swapping media is the other door into the project, and it was the wider one: it takes an
  // arbitrary file and needs no track or timing. Same contract as clip.add.
  const canvas = doc.canvas_config || {};
  const origin = assertOrigin({
    file: originalPath, width: op.width ?? old.width, height: op.height ?? old.height,
    canvas: [canvas.width || 1080, canvas.height || 1920], label: 'replace.media',
    projectDir: context.projectDir || null,
    generated: op.generated === true, derivedFrom: op.derivedFrom || null,
    derivedOffset: op.derivedOffset, allowEphemeral: op.allowEphemeral === true,
  });

  // CapCut repeats a material under one id. Byte-identical twins are one material and all of
  // them get the new media (below); writing only the first turned the copies into a
  // CONFLICTING_MATERIAL_ID. Twins that already differ are a collision to settle first.
  const twins = doc.materials.videos.filter(m => m.id === old.id);
  if (twins.some(m => JSON.stringify(m) !== JSON.stringify(old))) {
    throw new CapcutError(
      `replace.media: material ${old.id} has ${twins.length} copies that differ; run \`capcutctl sync\` `
      + '(or settle the copies) before replacing its media.',
      { code: 'CONFLICTING_MATERIAL_ID', exitCode: 2, details: { id: old.id } });
  }
  const shared = segmentsReferencing(doc, old.id).length > 1;
  let material = old;
  if (shared) {
    material = clone(old);
    material.id = mint(`mat:replace:${seg.id}`);
    (doc.materials.videos ||= []).push(material);
    seg.material_id = material.id;
  }
  let dest = path.resolve(op.path);
  if (op.localize && context.projectDir) {
    dest = localizeMedia(context.projectDir, dest, undefined, { dryRun: context.dryRun });
  }
  // Refuse here rather than letting validateDocument roll the whole transaction back with a
  // MISSING_MEDIA dump — the same check opMaterialRelink does.
  if (!context.dryRun && !fs.existsSync(dest)) {
    throw new CapcutError(`replace.media: ${dest} does not exist.`, { code: 'MISSING_MEDIA', exitCode: 2 });
  }
  material.path = dest;
  material.material_name = path.basename(dest);
  // CapCut opens a video typed `photo` as a still and stops the export on "Link media" (-326).
  if (material.type === 'photo' && /\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(dest)) material.type = 'video';
  if ('media_path' in material) material.media_path = '';
  if (op.width) material.width = op.width;
  if (op.height) material.height = op.height;
  if (op.mediaDuration != null) material.duration = op.mediaDuration;

  const tt = seg.target_timerange;
  // The derived file starts O seconds into the original, so the same moment sits O seconds
  // earlier in it. `--derived-offset` used to be recorded and nothing else: the clip kept
  // reading the ORIGINAL's window from the trimmed file, O seconds late (or past its end).
  // Only the CLI asks for this; blur and denoise derive full-length files and keep the window.
  const offsetUs = op.remapDerivedWindow && !op.retime && Number(op.derivedOffset) > 0 ? US(Number(op.derivedOffset)) : 0;
  if (offsetUs && seg.source_timerange) {
    const st = seg.source_timerange;
    if (st.start < offsetUs) {
      throw new CapcutError(
        `replace.media: this clip reads source from ${r3(S(st.start))}s, before ${path.basename(dest)} begins `
        + `(--derived-offset ${r3(S(offsetUs))}s into the original). Re-derive from an earlier point, or pass --retime.`,
        { code: 'SOURCE_BEFORE_START', exitCode: 2 });
    }
    rescaleKeyframes(seg, st.start, st.duration, st.start - offsetUs, st.duration);
    seg.source_timerange = { start: st.start - offsetUs, duration: st.duration };
  }
  if (op.retime && seg.source_timerange && Number.isFinite(material.duration)) {
    const speed = material.duration / tt.duration;
    seg.source_timerange = { start: 0, duration: material.duration };
    seg.speed = speed;
    setSpeedMaterial(doc, seg, speed);
  } else if (seg.source_timerange && Number.isFinite(material.duration)) {
    // Keeping the current window onto a SHORTER file used to die as a SOURCE_AFTER_END
    // rollback dump. Say what is wrong and what to pass instead.
    const st = seg.source_timerange;
    st.duration = endWithFile(st.start, st.duration, material.duration);
    if (st.start + st.duration > material.duration + 1) {
      throw new CapcutError(
        `replace.media: this clip reads source ${r3(S(st.start))}-${r3(S(st.start + st.duration))}s `
        + `but ${path.basename(dest)} is only ${r3(S(material.duration))}s long. Pass --retime to `
        + 'rebuild the window from the new file.',
        { code: 'SOURCE_AFTER_END', exitCode: 2 });
    }
  }
  stampOrigin(material, origin);
  annotateMediaSource(material, seg, originalPath, dest, context, origin);
  if (!shared) {
    for (const twin of twins) {
      if (twin === material) continue;
      for (const key of Object.keys(twin)) delete twin[key];
      Object.assign(twin, clone(material));
    }
  }
  return { changed: 1, id: seg.id, materialId: material.id, path: dest, origin: origin.kind, shared: shared && true,
    ...(offsetUs ? { source: [r3(S(seg.source_timerange.start)), r3(S(seg.source_timerange.start + seg.source_timerange.duration))],
      shiftedBy: r3(S(offsetUs)) } : {}) };
}


function probeDurationUs(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
    const s = Number(out);
    return s > 0 ? Math.round(s * 1e6) : 0;
  } catch {
    return 0;
  }
}

/**
 * Copy every outside video into Resources/CapcutctlMedia and relink.
 * Same-basename takes (every rl2 file is screen.mp4) get unique names from their parent folder.
 * CapCut cache SFX/stock stay put — those are already inside the sandbox.
 * Duplicate material records (CapCut repeats ids) are made identical so doctor
 * does not report CONFLICTING_MATERIAL_ID after the path change.
 */
export function opLocalizeAll(doc, op, context = {}) {
  const projectDir = context.projectDir;
  if (!projectDir) throw new CapcutError('media.localize needs a project directory.', { code: 'NO_PROJECT' });
  const kinds = op.kinds || ['videos'];
  const copied = [];
  const seen = new Map();
  for (const kind of kinds) {
    for (const mat of doc.materials?.[kind] || []) {
      const src = mat.path;
      if (typeof src !== 'string' || !src.startsWith('/')) continue;
      if (isLocalMedia(projectDir, src) || isCapCutCachePath(src)) continue;
      if (!fs.existsSync(src)) continue;
      let dest = seen.get(src);
      if (!dest) {
        dest = localizeMedia(projectDir, src, undefined, { dryRun: context.dryRun });
        seen.set(src, dest);
        copied.push({ from: src, to: dest });
      }
      mat.path = dest;
      if ('media_path' in mat) mat.media_path = '';
      mat.material_name = path.basename(dest);
      if (!(mat.duration > 0)) mat.duration = probeDurationUs(dest);
      annotateMediaSource(mat, null, src, dest, context);
    }
  }
  // Which paths this run actually put inside the project. A sibling record for the same id
  // may still point at the CapCut cache or at a file that no longer exists — the very
  // condition localize is run to fix — so `best` must be chosen by whether the path is GOOD,
  // not by `duration > 0` alone. It used to copy the un-localized path back over the
  // localized one: a silent revert, or a MISSING_MEDIA rollback when the path was gone.
  const localized = new Set(seen.values());
  const pathRank = m => (localized.has(m.path) ? 4 : 0)
                      + (isLocalMedia(projectDir, m.path) ? 2 : 0)
                      + (typeof m.path === 'string' && m.path && fs.existsSync(m.path) ? 1 : 0);
  for (const kind of kinds) {
    const byId = new Map();
    for (const mat of doc.materials?.[kind] || []) {
      if (!mat?.id) continue;
      if (!byId.has(mat.id)) byId.set(mat.id, []);
      byId.get(mat.id).push(mat);
    }
    for (const clones of byId.values()) {
      if (clones.length < 2) continue;
      // Stable sort, so equally-ranked records keep their order and this still resolves to
      // the old "first record with a duration" when no path is better than any other.
      const best = [...clones].sort((a, b) =>
        pathRank(b) - pathRank(a) || (b.duration > 0) - (a.duration > 0))[0];
      // The winning path may carry no probed duration yet; do not zero out one we have.
      const duration = best.duration > 0
        ? best.duration
        : (clones.find(m => m.duration > 0)?.duration ?? best.duration);
      for (const m of clones) {
        m.path = best.path;
        m.duration = duration;
        m.material_name = best.material_name;
        if (best.width) m.width = best.width;
        if (best.height) m.height = best.height;
        for (const key of ['original_path', 'source_path', 'source_take_id']) {
          if (best[key] != null) m[key] = best[key];
        }
        if ('media_path' in m) m.media_path = '';
      }
    }
  }
  return { changed: copied.length, copied };
}

const MAIN_TRACK = 'the main/cover track, which stays empty — move the clip to an overlay first';

/**
 * Resolve --at/--track to a single segment.
 *
 * Refuses the flag=0 main track. `resolveAddTrack` already guarded it, but every OTHER verb
 * (remove / volume / trim / shift / fade / keyframe) came through here, which filtered on
 * `type === 'video'` alone — so all six could edit the cover track that is supposed to stay
 * empty. That is rule zero of this project's style, and nothing downstream re-checks.
 *
 * Rule zero is about the *video* cover track only. CapCut writes `flag=0` on every audio and
 * text track by convention (verified across four hand-cut drafts) — so guarding on
 * `flag === 0` alone made every SFX, music and text cue unreachable, and polish's own sound lane could not be nudged or removed except
 * by hand in the CapCut UI. Scope the refusal to video.
 */
const isCoverTrack = t => t?.type === 'video' && t?.flag === 0;

export function resolveClip(doc, { at, track, id } = {}) {
  const refuseMain = entry => {
    if (isCoverTrack(entry.track)) {
      throw new CapcutError(`segment ${entry.segment.id} is on ${MAIN_TRACK}.`, { code: 'MAIN_TRACK', exitCode: 2 });
    }
    return entry;
  };
  if (id) {
    const hits = allSegments(doc).filter(e => e.segment.id === id);
    if (hits.length !== 1) throw new CapcutError(`no unique segment id ${id}`, { code: 'SELECTOR_EMPTY', exitCode: 2 });
    return refuseMain(hits[0]);
  }
  if (at == null) throw new CapcutError('need --at SECONDS or --segments ID', { code: 'SELECTOR_EMPTY', exitCode: 2 });
  const us = US(at);
  // `track` may legitimately be the number 0 or the string '0'; `String(track || '')` turned
  // both into '' and skipped BOTH branches, so a numeric 0 silently meant "no filter".
  const spec = track == null || track === '' ? null : String(track);
  const numeric = spec != null && /^\d+$/.test(spec);
  const hits = [];
  for (const [ti, t] of (doc.tracks || []).entries()) {
    if (isCoverTrack(t)) continue;                    // never selectable, even by explicit index
    if (numeric && ti !== Number(spec)) continue;
    if (spec != null && !numeric && t.name !== spec) continue;
    for (const s of t.segments || []) {
      const tr = s.target_timerange;
      if (tr && tr.start <= us && us < tr.start + tr.duration) hits.push({ segment: s, track: t, trackIndex: ti });
    }
  }
  if (hits.length !== 1) {
    const onMain = numeric && isCoverTrack(doc.tracks?.[Number(spec)]);
    if (onMain) throw new CapcutError(`track ${spec} is ${MAIN_TRACK}.`, { code: 'MAIN_TRACK', exitCode: 2 });
    throw new CapcutError(`${hits.length} clips cover ${at}s. Pass --track NAME|N.`, { code: 'SELECTOR_AMBIGUOUS', exitCode: 2 });
  }
  return hits[0];
}

/** Evaluate a resting value without pretending to understand native Bezier handles. */
export function cameraValue(segment, property, atUs, fallback) {
  const keys = (segment.common_keyframes || []).find(k => k.property_type === property)?.keyframe_list || [];
  const points = [...keys].sort((a, b) => a.time_offset - b.time_offset);
  if (!points.length) return fallback;
  if (atUs <= points[0].time_offset) return points[0].values[0];
  if (atUs >= points.at(-1).time_offset) return points.at(-1).values[0];
  const b = points.findIndex(p => p.time_offset >= atUs), a = points[b - 1], end = points[b];
  if (end.time_offset === atUs) return end.values[0];
  if ([a, end].some(p => p.curveType && p.curveType !== 'Line')) {
    throw new CapcutError('Camera move starts inside an eased animation; choose an existing key or clear that camera move first.',
      { code: 'MOTION_OVERLAP', exitCode: 2 });
  }
  return a.values[0] + (end.values[0] - a.values[0]) * (atUs - a.time_offset) / (end.time_offset - a.time_offset);
}

export const CAMERA_PROPERTIES = new Set(['KFTypeScaleX', 'KFTypeScaleY', 'KFTypePositionX', 'KFTypePositionY', 'KFTypeRotation']);
const linkedScale = s => s.uniform_scale?.on ?? ((s.clip?.scale?.x ?? 1) === (s.clip?.scale?.y ?? 1));

/**
 * The source row a split (line) mask cuts at, and which side of it shows: `lower` when the mask
 * is turned 180 degrees (the lower half of the split). `band` is the visible source rows.
 * One formula for keyframe --focus, punch and the polished cursor.
 */
export function maskVisibleRow(material, mask) {
  const sh = Number(material?.height);
  if (!mask || !(sh > 0)) return null;
  const row = sh * (1 - (mask.config?.centerY || 0)) / 2;
  const lower = Number(mask.config?.rotation || 0) === 180;
  return { row, lower, band: lower ? [row, sh] : [0, row] };
}

/** The source rows of a split that stand on the canvas: its seam is on canvas row `seam`, and one source row takes `pixels` there. */
const rowsInView = ({ row, lower }, seam, pixels, sourceH, canvasH) => (lower ? [row, row + (canvasH - seam) / pixels] : [row - seam / pixels, row])
  .map(value => Math.round(Math.max(0, Math.min(sourceH, value))));

/** A split clip as it stands: `maskVisibleRow`, the canvas row of its seam, and the source rows that are seen (`shown`). */
export function splitView(material, segment, mask, [W, H]) {
  const split = maskVisibleRow(material, mask);
  if (!split) return null;
  const { transform, scale } = segment.clip || {}, pixels = Math.min(W / material.width, H / material.height) * (scale?.y ?? 1);
  const seam = H / 2 - (transform?.y ?? 0) * H / 2 + (split.row - material.height / 2) * pixels;
  return { ...split, seam, shown: rowsInView(split, seam, pixels, material.height, H) };
}

/** The canvas row where a split face above this clip begins: below it the clip is not seen. Null when no such face covers all of its time. */
function faceEdge(doc, { segment, trackIndex }, [W, H]) {
  const principal = principalIndex(doc), { start, duration } = segment.target_timerange;
  if (principal == null || principal <= trackIndex) return null;
  const edges = (doc.tracks[principal].segments || []).filter(({ target_timerange: t }) => overlaps(start, start + duration, t.start, t.start + t.duration)).map(face => {
    const material = (doc.materials?.videos || []).find(m => m.id === face.material_id);
    const mask = face.enable_video_mask !== false && (doc.materials?.common_mask || [])
      .find(m => m.resource_type === 'line' && !m.config?.invert && (face.extra_material_refs || []).includes(m.id));
    const split = splitView(material, face, mask, [W, H]);
    return split?.lower ? split.seam : NaN;
  });
  return edges.length && edges.every(Number.isFinite) ? Math.max(...edges) : null;
}

function cameraRect(value, name, width, height) {
  const r = typeof value === 'string' ? value.split(',').map(Number) : value;
  if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite)
      || r[0] < 0 || r[1] < 0 || r[2] <= 0 || r[3] <= 0
      || r[0] + r[2] > width + 1e-6 || r[1] + r[3] > height + 1e-6) {
    throw new CapcutError(`${name} needs x,y,width,height inside ${width}x${height}.`, { code: 'BAD_FOCUS', exitCode: 2 });
  }
  return r;
}

/** Native camera move; source-space focus and its linked frame share the same transform. */
export function opScaleKeyframe(doc, op) {
  SEED = op.__seed || null;
  const entry = resolveOpClip(doc, op);
  const segment = entry?.segment;
  if (!segment) throw new CapcutError('keyframe: no segment matched.', { code: 'SELECTOR_EMPTY', exitCode: 2 });
  if (entry.track.type !== 'video') throw new CapcutError('Camera keyframes require a video overlay.', { code: 'NOT_VIDEO', exitCode: 2 });
  if (op.path) {
    // rigid: move the whole clip, mask included (a circle face flying into its corner). CapCut and qa
    // both keep a mask in clip space, so the border travels with the clip instead of cropping anew.
    if (segment.reverse || (!op.rigid && (doc.materials.common_mask||[]).some(m=>(segment.extra_material_refs||[]).includes(m.id)))
      || (doc.materials.speeds||[]).some(m=>(segment.extra_material_refs||[]).includes(m.id)&&m.curve_speed)) {
      throw new CapcutError('Sampled camera paths require an unmasked forward constant-speed clip.', {code:'MOTION_MASK_UNSUPPORTED',exitCode:2});
    }
    const st = segment.source_timerange;
    if (!Array.isArray(op.path) || !op.path.length || op.path.some((p,i)=>!Number.isFinite(p.t)
      || !Array.isArray(p.v) || p.v.length!==4 || !p.v.every(Number.isFinite) || p.v[0]<=0 || p.v[1]<=0
      || US(p.t)<st.start || US(p.t)>st.start+st.duration || (i && US(p.t)<=US(op.path[i-1].t)))) {
      throw new CapcutError('Invalid sampled camera path.', {code:'BAD_MOTION_PATH',exitCode:2});
    }
    writeCameraPath(segment,op.path,{seed:op.__seed,ease:op.ease!==false});
    return {changed:1,id:segment.id,keys:op.path.length};
  }
  const owner = segment.screen_recording_id || segment.screenRecordingId || segment.id;
  const frames = allSegments(doc).map(e => e.segment).filter(s => segment.desc === 'layout:screen-recording' && s.desc === 'layout:screen-frame'
    && (s.screen_recording_id || s.screenRecordingId || s.layout_owner_id) === owner);
  if (op.clear) {
    for (const s of [segment, ...frames]) s.common_keyframes = (s.common_keyframes || []).filter(k => !CAMERA_PROPERTIES.has(k.property_type));
    return { changed: 1 + frames.length, id: segment.id, cleared: [...CAMERA_PROPERTIES] };
  }
  if ([segment, ...frames].some(s => (doc.materials?.speeds || [])
    .some(m => (s.extra_material_refs || []).includes(m.id) && m.curve_speed))) {
    throw new CapcutError('Camera motion requires constant playback speed; remove the speed curve first.', { code: 'MOTION_SPEED_CURVE', exitCode: 2 });
  }
  const st = segment.source_timerange || { start: 0, duration: segment.target_timerange.duration };
  const tt = segment.target_timerange;
  const speed = st.duration / tt.duration;
  const at = op.at != null ? op.at : S(tt.start) + 0.4;
  const ramp = op.ramp ?? 0.2;
  const available = S(tt.start + tt.duration) - at;
  if (![at, ramp, speed, st.start].every(Number.isFinite) || ramp <= 0 || speed <= 0
      || at < S(tt.start) || available < ramp) {
    throw new CapcutError('Camera ramp would clamp outside the clip; choose an earlier --at or a shorter --ramp.', { code: 'KEYFRAME_CLAMPED', exitCode: 2 });
  }
  const hold = op.hold ?? Math.min(1.6, Math.max(0, available - 2 * ramp));
  const release = op.hold !== 0;
  if (!Number.isFinite(hold) || hold < 0 || (release && 2 * ramp + hold > available + 1e-6)) {
    throw new CapcutError(`Camera hold and return need ${r3(2 * ramp + hold)}s; only ${r3(available)}s remain. Use a shorter --hold or --hold 0 for a push only.`,
      { code: 'MOTION_TOO_SHORT', exitCode: 2 });
  }
  const c0 = st.start + US((at - S(tt.start)) * speed);
  const offsets = [c0, c0 + US(ramp * speed), ...(release ? [c0 + US((ramp + hold) * speed), c0 + US((2 * ramp + hold) * speed)] : [])];
  const base = {
    x: cameraValue(segment, 'KFTypeScaleX', c0, segment.clip?.scale?.x ?? 1),
    y: cameraValue(segment, 'KFTypeScaleY', c0, segment.clip?.scale?.y ?? segment.clip?.scale?.x ?? 1),
    tx: cameraValue(segment, 'KFTypePositionX', c0, segment.clip?.transform?.x ?? 0),
    ty: cameraValue(segment, 'KFTypePositionY', c0, segment.clip?.transform?.y ?? 0),
  };
  if (linkedScale(segment) && (segment.common_keyframes || []).some(k => k.property_type === 'KFTypeScaleX')
      && !(segment.common_keyframes || []).some(k => k.property_type === 'KFTypeScaleY')) base.y = base.x;
  if (cameraValue(segment, 'KFTypeAlpha', c0, segment.clip?.alpha ?? 1) <= 0) {
    throw new CapcutError('Selected clip is invisible; select the visible face or recording.', { code: 'MOTION_HIDDEN', exitCode: 2 });
  }
  // Acceleration, not amplitude, is what reads as a tween. The harvested FreeCurveInOut is
  // the house curve on every camera move, so easing is the default and `--no-ease` (ease:false)
  // is the opt-out. Position follows scale rather than defaulting to Line: position keys are
  // written only where the frame is pinned to the scale — `--focus` (how `punch` writes), a
  // split mask holding its seam, or a linked screen frame tracking its recording — and easing
  // one of a coupled pair without the other slides the seam mid-ramp. A scale-only push writes
  // no position keys at all, so it is unaffected either way.
  const ease = op.ease !== false;
  const easePosition = ease && op.easePosition !== false;
  const from = op.from ?? base.x;
  let to = op.to ?? from * profileValue('camera.push.scale'), tx = base.tx, ty = base.ty;
  const cc = doc.canvas_config || {}, W = cc.width || 1080, H = cc.height || 1920;
  const mat = (doc.materials?.videos || []).find(m => m.id === segment.material_id);
  const mask = segment.enable_video_mask !== false && (doc.materials?.common_mask || []).find(m => (segment.extra_material_refs || []).includes(m.id));
  if (mask && (mask.resource_type !== 'line' || mask.config?.invert || ![0, 180].includes(Number(mask.config?.rotation || 0)))) {
    throw new CapcutError('Camera motion on a circle or rotated mask moves its border. Use a full-face scene or select the screen recording.', { code: 'MOTION_MASK_UNSUPPORTED', exitCode: 2 });
  }
  if (op.viewport && !op.focus) throw new CapcutError('--viewport requires --focus.', { code: 'BAD_FOCUS', exitCode: 2 });
  let focusRect = null, focusNote = null;
  if (op.focus || mask) {
    const sw = mat?.width, sh = mat?.height;
    if (!(sw > 0 && sh > 0) || Math.abs(base.x - base.y) > 1e-6 || segment.clip?.rotation
        || segment.clip?.flip?.horizontal || segment.clip?.flip?.vertical) {
      throw new CapcutError('Focus requires known source dimensions and an unrotated, uniformly scaled recording.', { code: 'BAD_FOCUS', exitCode: 2 });
    }
    const fit = Math.min(W / sw, H / sh);
    const split = mask ? maskVisibleRow(mat, mask) : null;
    const row = split ? split.row : null;
    const seam = mask ? H / 2 - base.ty * H / 2 + (row - sh / 2) * fit * from : null;
    if (op.focus) {
      if (op.to != null || op.from != null) throw new CapcutError('--focus computes scale; omit --from/--to.', { code: 'BAD_FOCUS', exitCode: 2 });
      let [x, y, w, h] = cameraRect(op.focus, '--focus', sw, sh);
      const lower = Boolean(split?.lower);
      if (split) {
        // A rect computed from a rounded row (OCR boxes, punch) can overshoot the split by a
        // pixel. Clamp that to the row rather than refusing; a real overshoot still refuses.
        const over = lower ? row - y : y + h - row;
        const tolerance = Math.max(2, 0.002 * sh);
        if (over > 0 && over <= tolerance && h - over >= Math.max(1, h / 2)) {
          if (lower) y = row;
          h -= over;
          focusNote = `focus ${lower ? 'top' : 'bottom'} clamped ${r3(over)}px to the split row ${r3(row)}`;
        }
      }
      focusRect = [x, y, w, h];
      const edge = mask ? null : faceEdge(doc, entry, [W, H]);        // a recording without a seam of its own, under a split face
      const defaults = mask ? [0, lower ? seam : 0, W, lower ? H - seam : seam] : [0, 0, W, edge ?? H];
      const [vx, vy, vw, vh] = cameraRect(op.viewport || defaults, '--viewport', W, H);
      let pixels = Math.min(vw / w, vh / h) * 0.9;
      if (mask) {
        const band = rowsInView(split, seam, fit * from, sh, H);
        const details = { row: r3(row), lower, visibleSource: band, focus: [x, y, w, h].map(r3) };
        if (lower ? y < row : y + h > row) {
          throw new CapcutError(
            `Focus rectangle crosses the split mask at split row ${Math.round(row)} of ${sh}: only source rows `
            + `${band[0]}-${band[1]} are visible ${lower ? 'below' : 'above'} the seam. Select a region inside that band.`,
            { code: 'FOCUS_MASKED', exitCode: 2, details });
        }
        // The seam that a clip's numbers give is a hair off the round row (639.9998 for 640).
        if ((!lower && vy + vh > seam + 1) || (lower && vy < seam - 1)) {
          throw new CapcutError(
            `Viewport crosses the split seam (canvas y ${r3(seam)}, split row ${Math.round(row)} of the source). `
            + `Keep the viewport ${lower ? 'below' : 'above'} the seam.`,
            { code: 'FOCUS_MASKED', exitCode: 2, details: { ...details, seam: r3(seam) } });
        }
        pixels = Math.min(pixels, lower ? (vy + vh - seam) / (y + h - row) : (seam - vy) / (row - y));
      }
      const middle = () => [vx + vw / 2 - (x + w / 2 - sw / 2) * pixels, vy + vh / 2 - (y + h / 2 - sh / 2) * pixels];
      let [cx, cy] = middle();
      if (!frames.length) {
        // A focus at the edge of the picture cannot stand in the middle: a strip of what lies behind would
        // open beside it. The picture keeps covering what it covers now (a linked frame has its own check).
        const covered = (centre, size, limit) => [Math.max(0, centre - size * fit * from / 2), Math.min(limit, centre + size * fit * from / 2)];
        const across = covered(W / 2 + base.tx * W / 2, sw, W), down = covered(H / 2 - base.ty * H / 2, sh, H);
        if (mask) down[lower ? 0 : 1] = seam;
        else if (edge != null) down[1] = Math.min(down[1], edge);
        if (across[1] <= across[0] || down[1] <= down[0]) throw new CapcutError('The recording has no visible footprint on the canvas.', { code: 'MOTION_HIDDEN', exitCode: 2 });
        pixels = Math.max(pixels, (across[1] - across[0]) / sw, (down[1] - down[0]) / (mask ? split.band[1] - split.band[0] : sh));
        const asked = middle(), keep = (centre, size, [a, b]) => Math.max(b - size * pixels / 2, Math.min(a + size * pixels / 2, centre));
        [cx, cy] = [keep(asked[0], sw, across), mask ? asked[1] : keep(asked[1], sh, down)];
        const off = [cx - asked[0], cy - asked[1]].map(Math.round);
        // The seam holds the picture of a split, and a picture that keeps covering cannot bring every part of itself into view.
        const lands = [[cx + (x + w / 2 - sw / 2) * pixels, vx, vw, W / 2 + base.tx * W / 2, sw, 'columns', x, w],
          [mask ? seam + (y + h / 2 - row) * pixels : cy + (y + h / 2 - sh / 2) * pixels, vy, vh, H / 2 - base.ty * H / 2, sh, 'rows', y, h]];
        for (const [middleAt, low, size, centre, total, name, first, count] of lands) {
          if (middleAt >= low && middleAt <= low + size) continue;
          const shown = [low, low + size].map(edgeAt => Math.round(Math.max(0, Math.min(total, (edgeAt - centre) / (fit * from) + total / 2))));
          throw new CapcutError(`The middle of the focus (source ${name} ${Math.round(first)}-${Math.round(first + count)}) would not be seen: `
            + `only source ${name} ${shown.join('-')} stand in that place. Select a region inside them`
            + (name === 'rows' && !lower ? `, or bring this part there first: layout broll --row ${Math.round(first + count / 2)}.` : '.'),
          { code: 'FOCUS_MASKED', exitCode: 2, details: { [name]: shown, focus: focusRect.map(r3) } });
        }
        if (Math.abs(pixels / (fit * from) - 1) < 0.005) focusNote = [focusNote, 'no zoom in: the focus needs all that stands there now'].filter(Boolean).join('; ');
        if (off.some(Boolean)) focusNote = [focusNote, `the picture stands ${off.map(Math.abs).join('x')} px off the asked place, so that no empty strip opens at its edge`].filter(Boolean).join('; ');
      }
      to = pixels / fit;
      tx = (cx - W / 2) / (W / 2);
      ty = (H / 2 - cy) / (H / 2);
    }
    if (mask) ty = (H / 2 - (seam - (row - sh / 2) * fit * to)) / (H / 2);
  }
  if (![from, to, tx, ty].every(Number.isFinite) || from <= 0 || to <= 0) {
    throw new CapcutError('Camera scales must be finite and positive.', { code: 'BAD_SCALE', exitCode: 2 });
  }
  if (frames.length && mat?.width > 0 && mat?.height > 0) {
    const fit = Math.min(W / mat.width, H / mat.height);
    const halfW = mat.width * fit * to / 2, halfH = mat.height * fit * to * base.y / base.x / 2;
    const cx = W / 2 + tx * W / 2, cy = H / 2 - ty * H / 2;
    if (cx - halfW < 8 || cx + halfW > W - 8 || cy - halfH < 8 || cy + halfH > H - 8) {
      throw new CapcutError('Camera move would push the framed recording off canvas. Use a smaller scale/larger focus rectangle, or a split-screen detail shot. The viewport is not a crop mask.',
        { code: 'MOTION_FRAME_CLIPPED', exitCode: 2 });
    }
  }
  const plans = [{ segment, base, target: { x: to, y: to * base.y / base.x, tx, ty } }];
  for (const frame of frames) {
    // A framed screen is one camera group: the border follows its recording exactly.
    const ft = frame.target_timerange;
    if (!ft || ft.start > tt.start || ft.start + ft.duration < tt.start + tt.duration) {
      throw new CapcutError('The linked frame does not cover this recording. Reapply its screen layout before moving it.', { code: 'MOTION_FRAME_RANGE', exitCode: 2 });
    }
    const f = frame.clip || {}, ratio = to / from;
    const frameUs = (frame.source_timerange?.start ?? 0) + US((at - S(ft.start)) * (frame.source_timerange?.duration ?? ft.duration) / ft.duration);
    const fb = { x: cameraValue(frame, 'KFTypeScaleX', frameUs, f.scale?.x ?? 1),
      y: cameraValue(frame, 'KFTypeScaleY', frameUs, f.scale?.y ?? 1),
      tx: cameraValue(frame, 'KFTypePositionX', frameUs, f.transform?.x ?? 0),
      ty: cameraValue(frame, 'KFTypePositionY', frameUs, f.transform?.y ?? 0) };
    if (linkedScale(frame) && (frame.common_keyframes || []).some(k => k.property_type === 'KFTypeScaleX')
        && !(frame.common_keyframes || []).some(k => k.property_type === 'KFTypeScaleY')) fb.y = fb.x;
    const startRatio = from / base.x;
    fb.x *= startRatio; fb.y *= startRatio;
    fb.tx = base.tx + (fb.tx - base.tx) * startRatio;
    fb.ty = base.ty + (fb.ty - base.ty) * startRatio;
    plans.push({ segment: frame, base: fb,
      target: { x: fb.x * ratio, y: fb.y * ratio,
        tx: tx + (fb.tx - base.tx) * ratio, ty: ty + (fb.ty - base.ty) * ratio } });
  }
  for (const plan of plans) {
    const s = plan.segment;
    const props = [['KFTypeScaleX', 'x'],
      ...(!linkedScale(s) || (s.common_keyframes || []).some(k => k.property_type === 'KFTypeScaleY') || Math.abs(plan.base.x - plan.base.y) > 1e-6 ? [['KFTypeScaleY', 'y']] : []),
      ...(op.focus || mask || s !== segment ? [['KFTypePositionX', 'tx'], ['KFTypePositionY', 'ty']] : [])];
    for (const [property, key] of props) {
      const first = s === segment && (key === 'x' || key === 'y')
        ? from * (key === 'y' ? base.y / base.x : 1) : plan.base[key];
      const values = [first, plan.target[key], ...(release ? [plan.target[key], first] : [])];
      const ss = s.source_timerange || { start: 0, duration: s.target_timerange.duration };
      const sourceTime = time => ss.start + Math.round(((time - st.start) / speed + tt.start - s.target_timerange.start) * ss.duration / s.target_timerange.duration);
      const list = offsets.map((time, i) => ({ id: mint(`${s.id}:${property}:${time}`), curveType: 'Line',
        time_offset: sourceTime(time), left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 },
        values: [values[i]], string_value: '', graphID: '' }));
      const isPosition = property === 'KFTypePositionX' || property === 'KFTypePositionY';
      const eased = isPosition ? easePosition : ease;
      // Native 9.4.0 keeps FreeCurveInOut and its handles, but clears graphID.
      const written = eased ? applyFreeCurve(list, FREE_CURVE_HANDLES, i => (i === 1 ? to < from : i === 3 && to > from)) : list;
      const previous = (s.common_keyframes || []).find(k => k.property_type === property);
      const outside = (previous?.keyframe_list || []).filter(k => k.time_offset < written[0].time_offset || k.time_offset > written.at(-1).time_offset);
      const merged = [...outside, ...written].sort((a, b) => a.time_offset - b.time_offset)
        .filter((p, i, all) => i === all.length - 1 || p.time_offset !== all[i + 1].time_offset);
      s.common_keyframes = [...(s.common_keyframes || []).filter(k => k.property_type !== property),
        { id: previous?.id || mint(`${s.id}:${property}`), material_id: '', property_type: property, keyframe_list: merged }];
    }
  }
  return { changed: plans.length, id: segment.id, offsets: offsets.map(k => r3(S(k))), from, to,
    shape: release ? 'push-hold-release' : 'push', hold, shortenedHold: op.hold == null && hold < 1.6,
    focus: focusNote ? focusRect.map(r3) : (op.focus || null), ...(focusNote ? { note: focusNote } : {}),
    transform: { x: tx, y: ty }, frameIds: frames.map(s => s.id),
    ease,
    easePosition,
    ...(ease || easePosition ? { verifiedIn: 'CapCut 9.4.0' } : {}),
  };
}

function resolveOpClip(doc, op) {
  // Always through resolveClip: the selector.id branch used to look segments up directly and
  // so skipped the main-track guard that every other path goes through.
  return resolveClip(doc, { at: op.at, track: op.track, id: op.selector?.id || op.id });
}

/** Move a clip on the timeline. Extends / slides the endcard the same way add does. */
export function opClipShift(doc, op, context = {}) {
  SEED = op.__seed || null;
  const entry = resolveOpClip(doc, op);
  if (op.by == null) throw new CapcutError('clip.shift requires by seconds.', { code: 'BAD_TIME', exitCode: 2 });
  const tt = entry.segment.target_timerange;
  let next = tt.start + US(op.by);
  if (next < 0) throw new CapcutError('clip.shift: target start would be negative.', { code: 'BAD_TIME', exitCode: 2 });
  const except = entry.segment.id, label = 'clip.shift';
  const room = roomFor(doc, entry.track, next, tt.duration, { except, label });
  // The clip keeps its length: it goes on by the sliver at its start, or stays back by the one at its end.
  if (room.duration < tt.duration) {
    next = Math.max(0, room.start > next ? room.start : next - (tt.duration - room.duration));
    // There it must fit with its whole length: in a gap that is a sliver too short it lay over the other neighbour.
    roomFor(doc, entry.track, next, tt.duration, { except, label, fps: Infinity });
  }
  // Slide BEFORE moving: at its old start the clip is still behind the endcard, so it is not
  // itself caught by the slide and then moved a second time.
  const slid = slidePreserved(doc, context, next + tt.duration, op, { wasAtUs: tt.start });
  tt.start = next;
  if (entry.segment.render_timerange?.duration) entry.segment.render_timerange.start = next;
  if (next + tt.duration > (doc.duration || 0) + 1) doc.duration = next + tt.duration;
  return { changed: 1, id: entry.segment.id, at: r3(S(next)), duration: r3(S(tt.duration)), extended: slid.extended,
    preserved: slid.preserved ? { start: r3(S(slid.preserved.start)), end: r3(S(slid.preserved.end)) } : null };
}

/**
 * Change the source window; speed follows source/target. Keyframes rescale with the window.
 * On the principal (talking-head) track only a same-length slip is allowed; `retime` keeps the
 * current speed and resizes the clip on the timeline instead.
 */
export function opClipTrim(doc, op) {
  SEED = op.__seed || null;
  const entry = resolveOpClip(doc, op);
  const st = entry.segment.source_timerange || { start: 0, duration: entry.segment.target_timerange.duration };
  const tt = entry.segment.target_timerange;
  let srcStart, srcDur;
  if (Array.isArray(op.src) && op.src.length === 2) {
    srcStart = US(op.src[0]);
    srcDur = US(op.src[1] - op.src[0]);
  } else if (op.start != null && op.duration != null) {
    srcStart = US(op.start);
    srcDur = US(op.duration);
  } else {
    throw new CapcutError('clip.trim requires src [IN, OUT] or start+duration.', { code: 'BAD_TIME', exitCode: 2 });
  }
  if (!(srcDur > 0)) throw new CapcutError('clip.trim: source duration must be positive.', { code: 'BAD_TIME', exitCode: 2 });
  if (srcStart < 0) throw new CapcutError('clip.trim: source start cannot be negative.', { code: 'BAD_TIME', exitCode: 2 });
  // Refuse a window past the end of the file here; it used to reach validateDocument and roll
  // the whole transaction back with a SOURCE_AFTER_END dump instead of naming the numbers.
  const material = (Object.values(doc.materials || {}).find(v => Array.isArray(v) && v.some(m => m?.id === entry.segment.material_id)) || [])
    .find(m => m?.id === entry.segment.material_id);
  srcDur = endWithFile(srcStart, srcDur, material?.duration);
  if (Number.isFinite(material?.duration) && srcStart + srcDur > material.duration + 1) {
    throw new CapcutError(
      `clip.trim: source ${r3(S(srcStart))}-${r3(S(srcStart + srcDur))}s exceeds `
      + `${material.material_name || 'the media'} (${r3(S(material.duration))}s).`,
      { code: 'SOURCE_AFTER_END', exitCode: 2 });
  }
  const oldStart = st.start, oldDur = st.duration;
  const speedFrom = oldDur / tt.duration;
  // --retime keeps the clip's current speed and resizes its slot on the timeline instead.
  let targetDur = op.retime ? Math.round(srcDur / speedFrom) : tt.duration;
  if (!(targetDur > 0)) throw new CapcutError('clip.trim: the retimed clip would have no duration.', { code: 'BAD_TIME', exitCode: 2 });
  // The talking head plays at 1x. A longer or shorter window on the principal track used to
  // speed the face up or down silently (pace refuses the same thing with PRINCIPAL_TRACK).
  let principal = null;
  try { principal = principalTrack(doc).track; }
  catch (error) { if (error.code !== 'NO_PRINCIPAL_TRACK') throw error; }
  const frameUs = 1e6 / (doc.fps || 30);
  if (!op.retime && principal && principal === entry.track && Math.abs(srcDur - tt.duration) > frameUs) {
    throw new CapcutError(
      `clip.trim: ${entry.segment.id} is on the talking-head track; source ${r3(S(srcDur))}s into a `
      + `${r3(S(tt.duration))}s slot would play the face at ${r3(srcDur / tt.duration)}x. `
      + 'Faces stay 1x: recut with cut --keep, or --retime.',
      { code: 'PRINCIPAL_TRACK', exitCode: 2 });
  }
  // --retime resizes the slot without moving what follows: on the talking-head track that
  // leaves a gap (shorter) or an overlap (longer) before the next face clip. Only the last
  // clip there may change length; mid-track, ripple or recut instead.
  if (op.retime && principal && principal === entry.track && Math.abs(targetDur - tt.duration) > frameUs) {
    const end = tt.start + tt.duration;
    const next = (entry.track.segments || []).filter(s => s !== entry.segment && s.target_timerange
      && s.target_timerange.start >= end - frameUs).sort((a, b) => a.target_timerange.start - b.target_timerange.start)[0];
    if (next) {
      throw new CapcutError(
        `clip.trim --retime: ${entry.segment.id} is on the talking-head track and ${next.id} follows it at `
        + `${r3(S(next.target_timerange.start))}s; ${targetDur < tt.duration ? 'a shorter' : 'a longer'} slot would leave `
        + `${targetDur < tt.duration ? 'a gap' : 'an overlap'} on the face track. `
        + 'Recut with cut --keep, or ripple --from/--to to remove time on every track.',
        { code: 'PRINCIPAL_TRACK', exitCode: 2 });
    }
  }
  if (op.retime) targetDur = roomFor(doc, entry.track, tt.start, targetDur, { except: entry.segment.id, label: 'clip.trim' }).duration;
  entry.segment.source_timerange = { start: srcStart, duration: srcDur };
  if (op.retime) {
    tt.duration = targetDur;
    if (entry.segment.render_timerange?.duration) entry.segment.render_timerange.duration = targetDur;
    if (tt.start + targetDur > (doc.duration || 0)) doc.duration = tt.start + targetDur;
  }
  entry.segment.speed = srcDur / tt.duration;
  setSpeedMaterial(doc, entry.segment, entry.segment.speed);
  rescaleKeyframes(entry.segment, oldStart, oldDur, srcStart, srcDur);
  return { changed: 1, id: entry.segment.id,
    source: [r3(S(srcStart)), r3(S(srcStart + srcDur))], was: [r3(S(oldStart)), r3(S(oldStart + oldDur))],
    target: [r3(S(tt.start)), r3(S(tt.start + tt.duration))],
    speedFrom: r3(speedFrom), speed: r3(entry.segment.speed),
    speedChanged: Math.abs(entry.segment.speed - speedFrom) > 1e-6 };
}

/** Attach or update a harvested audio_fade extra. Durations are seconds. */
export function opClipFade(doc, op) {
  SEED = op.__seed || null;
  const entry = resolveOpClip(doc, op);
  const fadeIn = US(op.in ?? 0);
  const fadeOut = US(op.out ?? 0);
  if (fadeIn < 0 || fadeOut < 0) throw new CapcutError('clip.fade: --in/--out must be >= 0.', { code: 'BAD_TIME', exitCode: 2 });
  const fades = doc.materials.audio_fades ||= [];
  const byId = new Map(fades.map(f => [f.id, f]));
  const existingId = (entry.segment.extra_material_refs || []).find(id => byId.has(id));
  if (existingId) {
    byId.get(existingId).fade_in_duration = fadeIn;
    byId.get(existingId).fade_out_duration = fadeOut;
    return { changed: 1, id: entry.segment.id, fadeId: existingId, in: r3(S(fadeIn)), out: r3(S(fadeOut)), updated: true };
  }
  const copied = clone(AUDIO_FADE_TEMPLATE);
  copied.id = mint(`fade:${entry.segment.id}`);
  copied.fade_in_duration = fadeIn;
  copied.fade_out_duration = fadeOut;
  fades.push(copied);
  entry.segment.extra_material_refs = [...(entry.segment.extra_material_refs || []), copied.id];
  return { changed: 1, id: entry.segment.id, fadeId: copied.id, in: r3(S(fadeIn)), out: r3(S(fadeOut)), updated: false };
}

/** Clone the harvested camera record, also used for the sampled face path. */
export function writeCameraPath(segment, points, { seed, ease = false } = {}) {
  const source = loadPreset('signature').logoSegmentTemplate.common_keyframes[0];
  for (const [j, property] of ['KFTypeScaleX', 'KFTypeScaleY', 'KFTypePositionX', 'KFTypePositionY'].entries()) {
    const block = clone(source);
    block.property_type = property;
    block.id = seededId(seed, `${segment.id}:${property}`);
    const list = points.map(p => ({ ...clone(source.keyframe_list[0]),
      id: seededId(seed, `${segment.id}:${property}:${p.t}`), curveType: 'Line', time_offset: US(p.t),
      left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, values: [p.v[j]], string_value: '', graphID: '' }));
    block.keyframe_list = ease ? applyFreeCurve(list, FREE_CURVE_HANDLES, i => points[i].v[0] < points[i - 1].v[0]) : list;
    segment.common_keyframes = [...(segment.common_keyframes || []).filter(b => b.property_type !== property), block];
  }
}

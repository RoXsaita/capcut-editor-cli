/**
 * Pure geometry shared by the mograph renderer, the `mograph.place` op and the gate: where a box
 * lands in CapCut's clip units and back, whether it fills the frame, and whether it intrudes on the platform UI.
 */
import { keyframeValue } from './easing.mjs';
import { loadProfile } from './profile.mjs';

const hits = (box, z) => box.x < z.x + z.w && box.x + box.w > z.x && box.y < z.y + z.h && box.y + box.h > z.y;

/** The forbidden platform-UI zones a canvas box reaches into by more than `slack` px. */
export function safeZoneViolations(box, profile = loadProfile(), { slack = 0 } = {}) {
  const inner = { x: box.x + slack, y: box.y + slack, w: box.w - 2 * slack, h: box.h - 2 * slack };
  return (profile.safeZones?.forbidden || []).filter(z => hits(inner, z)).map(z => z.name);
}

/**
 * The numbers behind a safe-zone refusal: every zone the box intersects with its overlap in
 * px, and the smallest single horizontal or vertical `shift` that clears every zone and stays
 * on the canvas (null when none does). `suggestCenter` is the params.center that makes this move:
 * `center` is where the graphic stands now. The box is no help for it: shadows, a tag and the
 * way in make it larger on one side.
 */
export function safeZoneAdvice(box, profile = loadProfile(), center = null) {
  const zones = profile.safeZones?.forbidden || [];
  const canvas = profile.canvas || { width: 1080, height: 1920 };
  const found = zones.filter(z => hits(box, z)).map(z => ({
    name: z.name, zone: { x: z.x, y: z.y, w: z.w, h: z.h },
    overlapX: Math.round(Math.min(box.x + box.w, z.x + z.w) - Math.max(box.x, z.x)),
    overlapY: Math.round(Math.min(box.y + box.h, z.y + z.h) - Math.max(box.y, z.y)),
  }));
  if (!found.length) return { hits: [], shift: null, suggestCenter: null };
  const shifts = found.flatMap(({ zone: z }) => [
    { x: Math.floor(z.x - (box.x + box.w)), y: 0 }, { x: Math.ceil(z.x + z.w - box.x), y: 0 },
    { x: 0, y: Math.floor(z.y - (box.y + box.h)) }, { x: 0, y: Math.ceil(z.y + z.h - box.y) },
  ]);
  let best = null;
  for (const shift of shifts) {
    const moved = { ...box, x: box.x + shift.x, y: box.y + shift.y };
    if (moved.x < 0 || moved.y < 0 || moved.x + moved.w > canvas.width || moved.y + moved.h > canvas.height) continue;
    if (zones.some(z => hits(moved, z))) continue;
    if (!best || Math.abs(shift.x) + Math.abs(shift.y) < Math.abs(best.x) + Math.abs(best.y)) best = shift;
  }
  const moved = (at, by) => (by < 0 ? Math.floor : by > 0 ? Math.ceil : Math.round)(at + by);
  return { hits: found, shift: best, suggestCenter: best && center ? [moved(center[0], best.x), moved(center[1], best.y)] : null };
}

/** One line for a MOGRAPH_SAFE_ZONE message: the box, each overlap and the move that clears it. */
export function safeZoneText(box, advice) {
  const { shift, suggestCenter } = advice;
  const where = advice.hits.map(h => `${h.name} [${h.zone.x},${h.zone.y} ${h.zone.w}×${h.zone.h}] by ${h.overlapX}×${h.overlapY}px`);
  return `box [${box.x},${box.y} ${box.w}×${box.h}] overlaps ${where.join(', ')}; `
    + (!shift ? 'no single move clears it: make it smaller'
      : `${suggestCenter ? `try params.center [${suggestCenter.join(', ')}]` : `move it by [${shift.x}, ${shift.y}]`} `
        + '(the captions stand at y 634 in a split and at y 1402 on a full face)');
}

/** CapCut clip geometry for a canvas-pixel box: media is fitted to the canvas at scale 1. */
export function placementFor(box, canvas = { width: 1080, height: 1920 }, renderScale = 1) {
  const mw = box.w * renderScale, mh = box.h * renderScale;
  const fit = Math.min(canvas.width / mw, canvas.height / mh);
  const scale = box.w / (mw * fit);
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  return {
    scale,
    x: (cx - canvas.width / 2) / (canvas.width / 2),
    y: (canvas.height / 2 - cy) / (canvas.height / 2),
    width: mw,
    height: mh,
  };
}

const keysOf = (segment, property) => ((segment.common_keyframes || []).find(k => k.property_type === property)?.keyframe_list || [])
  .filter(k => Number.isFinite(k.values?.[0]));

/** The microsecond of its file that a clip shows at timeline second `at`. Its keyframes stand on this clock too. */
export const fileTimeUs = (segment, at) => (segment.source_timerange?.start || 0) + (at * 1e6 - (segment.target_timerange?.start || 0)) * (Number(segment.speed) || 1);

/** What a clip's property is at timeline second `at`, or `rest` without keyframes. */
function valueAt(segment, property, rest, at) {
  const keys = keysOf(segment, property);
  return keys.length ? keyframeValue([...keys].sort((a, b) => a.time_offset - b.time_offset), fileTimeUs(segment, at), rest) : rest;
}

/** Is this clip switched off in CapCut, alone or with its whole track? */
export const isSwitchedOff = (segment, track = null) => segment.visible === false || track?.visible === false || track?.hidden === true;

/** How much of a clip is seen, from 0 to 1: at timeline second `at`, or the most it ever shows. Our own screen layout can hide one too. */
export function clipOpacity(segment, track = null, at = null) {
  if (isSwitchedOff(segment, track) || segment.screen_layout_hidden === true) return 0;
  const rest = Number(segment.clip?.alpha ?? 1), keys = keysOf(segment, 'KFTypeAlpha');
  if (at != null) return valueAt(segment, 'KFTypeAlpha', rest, at);
  return keys.length ? Math.max(...keys.map(k => k.values[0])) : rest;
}

/** Where a clip sits on the canvas, in canvas px: at rest (the way back from placementFor), or at timeline second `at` of its moves. */
export function clipBox(segment, media, canvas = null, at = null) {
  const { width: cw = 1080, height: ch = 1920 } = canvas || {};
  const fit = Math.min(cw / media.width, ch / media.height);
  const { scale, transform } = segment.clip || {};
  const value = (property, rest) => (at == null ? rest : valueAt(segment, property, rest, at));
  const kx = value('KFTypeScaleX', scale?.x ?? 1), ky = value('KFTypeScaleY', value('KFTypeScaleX', scale?.y ?? scale?.x ?? 1));
  const w = media.width * fit * kx, h = media.height * fit * ky;
  return { x: (cw / 2) * (1 + value('KFTypePositionX', transform?.x ?? 0)) - w / 2,
    y: (ch / 2) * (1 - value('KFTypePositionY', transform?.y ?? 0)) - h / 2, w, h };
}

/** Does this box leave no canvas free? One percent on a side is an edge nobody sees. */
export function fillsCanvas(box, canvas = null) {
  const { width: cw = 1080, height: ch = 1920 } = canvas || {};
  return box.x <= 0.01 * cw && box.y <= 0.01 * ch && box.x + box.w >= 0.99 * cw && box.y + box.h >= 0.99 * ch;
}

/** The share of the canvas that a box takes, 0 to 1. With `part`, only what lies in that part of the canvas counts. */
export function canvasShare(box, canvas = null, part = null) {
  const { width: cw = 1080, height: ch = 1920 } = canvas || {}, p = part || { x: 0, y: 0, w: cw, h: ch };
  const w = Math.min(p.x + p.w, box.x + box.w) - Math.max(p.x, box.x), h = Math.min(p.y + p.h, box.y + box.h) - Math.max(p.y, box.y);
  return Math.max(0, w) * Math.max(0, h) / (cw * ch);
}

/** Does a mask cut this clip? The switch alone (enable_video_mask) says nothing: CapCut leaves it on without a mask. */
export function isMasked(doc, segment) {
  return segment.enable_video_mask !== false
    && (doc.materials?.common_mask || []).some(m => (segment.extra_material_refs || []).includes(m.id));
}

/**
 * Does a full-frame clip still show what is under it: through a blend mode, a chroma key or a background that is taken out,
 * or beside a crop or a turn? Nobody sees half a degree, and upside down it covers the same.
 */
function letsThrough(doc, segment, media, at) {
  const refs = segment.extra_material_refs || [], { effects = [], chromas = [] } = doc.materials || {}, crop = media.crop || {};
  return effects.some(m => m.type === 'mix_mode' && refs.includes(m.id)) || chromas.some(m => refs.includes(m.id)) || media.matting?.flag > 0
    || crop.upper_left_x > 0.01 || crop.upper_left_y > 0.01 || crop.lower_right_x < 0.99 || crop.lower_right_y < 0.99
    || Math.abs(valueAt(segment, 'KFTypeRotation', segment.clip?.rotation || 0, at) % 180) > 0.5;
}

/**
 * Is nothing under this clip left to see at timeline second `at`? Not under a masked, faded or see-through one, and not
 * beside a recording with bars. A .mov or .png can be see-through: `opaque()` answers for this one, and is asked last.
 */
export function hidesBelow(doc, { segment, track = null }, media, at, { opaque = () => false } = {}) {
  return media?.width > 0 && media?.height > 0 && !isMasked(doc, segment) && clipOpacity(segment, track, at) >= 0.99
    && fillsCanvas(clipBox(segment, media, doc.canvas_config, at), doc.canvas_config) && !letsThrough(doc, segment, media, at)
    && (media.capcutctl_mograph?.scene === true || /\.(mp4|m4v|jpe?g|heic)$/i.test(media.path || '') || opaque());
}

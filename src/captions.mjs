import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { CapcutError, allSegments, loadPreset, seededId, localizeMedia, principalEndUs, resolveMediaPath, removeUnreferencedMaterials } from './core.mjs';
import { keyframeValue } from './easing.mjs';
import { clipBox, clipOpacity } from './mograph-geometry.mjs';
import { coveringLayout, faceClips, hiddenFromAbove, talkingTrack } from './polish.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (code, message) => { throw new CapcutError(`${code}: ${message}`, {code}); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const CAPTION_FONT = {path:path.join(ROOT, 'tools/caption_engine/fonts/Changa-ExtraBold.ttf'), name:'Changa ExtraBold'};

// Logical Unicode only. CapCut, not a manual bidi pre-pass, shapes native text.
export function captionDisplayText(text, language = 'ar') {
  if (!['ar', 'fa', 'ur'].includes(language.split('-')[0])) return text.normalize('NFC');
  // A Latin word keeps Western digits: "GPT-5", never "GPT-٥".
  return text.normalize('NFC').split(/(\s+)/).map(word => /[a-z]/i.test(word) ? word
    : word.replace(/[0-9]/g, n => '٠١٢٣٤٥٦٧٨٩'[Number(n)]).replace(/%/g, '٪')).join('')
    .replace(/[\u064b-\u065f\u0670]/g, '');
}
function ownedDigest(doc, track) {
  const ids = new Set(track.segments.map(s => s.material_id));
  const clean = structuredClone(track);
  for (const s of clean.segments) s.desc = '';
  return hash({track:clean, texts:(doc.materials.texts || []).filter(m => ids.has(m.id))});
}

// Measured in a native export: size 15 drew a word 49px tall on a 1080x1920 canvas, so the
// 90px target is about 28.
const NATIVE_SIZE = 28;

/** The one caption style: white Changa ExtraBold, size 28, thin black stroke. Text is kept. */
export function houseStyle(mat, text, fontPath = CAPTION_FONT.path) {
  const style = {
    fill:{alpha:1,content:{render_type:'solid',solid:{alpha:1,color:[1,1,1]}}},
    font:{id:'',path:fontPath},range:[0,text.length],size:NATIVE_SIZE,
    strokes:[{content:{solid:{alpha:1,color:[0,0,0]}},width:4/90}],
  };
  Object.assign(mat, {content:JSON.stringify({styles:[style],text}),font_name:CAPTION_FONT.name,font_title:CAPTION_FONT.name,
    font_path:fontPath,font_size:NATIVE_SIZE,check_flag:15,alignment:1,has_shadow:false,background_style:0,
    border_color:'#000000',border_width:4/90,border_alpha:1,text_color:'#FFFFFF'});
}

/**
 * Put every word already on a captions:* track into the house style — the fix for drafts made
 * before 2026-10-11, when English words were set in Arial Unicode. Text, timing and position
 * stay exactly as they are (hand corrections included); only the look changes.
 */
/**
 * Caption tracks, whoever wrote them: `captions` (captions:NAME), the older SRT `caption` op
 * (a text track named captions… by default) and CapCut's own auto-captions (subtitle text).
 */
export function isCaptionTrack(doc, track) {
  if (track.type !== 'text') return false;
  if ((track.name || '').startsWith('captions')) return true;
  const subtitles = new Set((doc.materials?.texts || []).filter(m => m.type === 'subtitle').map(m => m.id));
  return (track.segments || []).some(s => subtitles.has(s.material_id));
}

/** What wrote a caption track: this command (captions:NAME), CapCut's auto-captions, or an SRT import. */
function captionTrackKind(doc, track) {
  if ((track.name || '').startsWith('captions:')) return 'captions';
  const subtitles = new Set((doc.materials?.texts || []).filter(m => m.type === 'subtitle').map(m => m.id));
  return (track.segments || []).some(s => subtitles.has(s.material_id)) ? 'subtitle' : 'srt';
}

function captionTrackList(doc, tracks) {
  return tracks.map(t => `${t.name || '(unnamed)'} (${captionTrackKind(doc, t)}, ${(t.segments || []).length} words)`).join(', ');
}

/** Splice caption tracks out and drop the text materials nothing else uses. */
function removeCaptionTracks(doc, tracks) {
  const gone = new Set(tracks);
  const ids = new Set(tracks.flatMap(t => (t.segments || []).flatMap(s => [s.material_id, ...(s.extra_material_refs || [])])).filter(Boolean));
  const removed = tracks.map(t => ({ name: t.name || '(unnamed)', kind: captionTrackKind(doc, t), words: (t.segments || []).length }));
  doc.tracks = doc.tracks.filter(t => !gone.has(t));
  removeUnreferencedMaterials(doc, ids);
  return removed;
}

export function opCaptionsRestyle(doc, op, context = {}) {
  if (!fs.existsSync(CAPTION_FONT.path)) fail('CAPTION_FONT_MISSING', CAPTION_FONT.path);
  const localized = context.projectDir ? localizeMedia(context.projectDir,CAPTION_FONT.path,undefined,{dryRun:context.dryRun}) : CAPTION_FONT.path;
  const segments = doc.tracks.filter(t => isCaptionTrack(doc, t)).flatMap(t => t.segments);
  const ids = new Set(segments.map(s => s.material_id));
  if (!ids.size) fail('CAPTION_NONE', 'No caption track to restyle.');
  // CapCut re-saves font paths as its ##_draftpath_placeholder_…## form; reuse the form this
  // draft already has for the Changa file so words already in style stay byte-identical.
  const same = p => p && (p === localized || (context.projectDir && resolveMediaPath(p, context.projectDir) === localized));
  const fontPath = (doc.materials.texts || []).map(m => m.font_path).find(same) || localized;
  let changed = 0;
  // A word scaled in CapCut's canvas draws at another size whatever its font size says.
  for (const seg of segments) {
    const scale = seg.clip?.scale;
    if (scale && (scale.x !== 1 || scale.y !== 1)) { seg.clip.scale = {x:1, y:1}; changed++; }
  }
  for (const mat of doc.materials.texts || []) {
    if (!ids.has(mat.id)) continue;
    let text = '';
    try { text = JSON.parse(mat.content || '{}').text ?? ''; } catch { text = mat.content || ''; }
    const look = m => { let st = {}; try { st = JSON.parse(m.content).styles?.[0] || {}; } catch { /* plain */ }
      return JSON.stringify([m.font_name, m.font_path, m.font_size, st.size, st.font?.path, st.fill, st.strokes, m.border_width]); };
    const before = look(mat);
    houseStyle(mat, text, fontPath);
    if (look(mat) !== before) changed++;
  }
  return {changed, words:ids.size};
}

export function validateCaptionCues(cues, duration) {
  if (!Array.isArray(cues) || !cues.length || cues.length > 10000) fail('CAPTION_CUES', 'Supply 1–10000 word cues.');
  let previous = -1; const ids = new Set(), bad = [];
  const checked = cues.map((cue, index) => {
    const {start, end, text} = cue || {}, position = cue?.position ?? HOUSE_POSITION;
    const refuse = (code, why) => bad.push({code, text:`Cue ${cue?.id ?? index + 1} "${text}": ${why}`});
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)
        || start < 0 || end <= start || start <= previous || end > duration + .001) {
      refuse('CAPTION_TIMING', `${start} to ${end} s must be finite, ordered, unique times inside the project content (0 to ${duration} s).`);
    } else previous = start;
    if (cue?.id == null || ids.has(String(cue.id))) refuse('CAPTION_ID', 'cue IDs must be present and unique.');
    const count = typeof text === 'string' ? text.trim().split(/\s+/).filter(Boolean).length : 0;
    if (count < 1 || count > 2 || text.length > 120) {
      refuse('CAPTION_TEXT', `a caption shows one word, or two short ones that belong together. ${count > 2
        ? `This one has ${count}: split it into ${Math.ceil(count / 2)} cues or more.` : count ? 'This one is longer than 120 letters.' : 'Give this one its word.'}`);
    }
    if (typeof position !== 'number' || !Number.isFinite(position) || position < 5 || position > 85) {
      refuse('CAPTION_POSITION', `position ${position} must be 5–85 percent from the bottom.`);
    }
    ids.add(String(cue?.id));
    return {...cue, text:String(text ?? '').trim(), position};
  });
  // All of them at once: one a time cost a new run each.
  if (bad.length) {
    const more = bad.length > 20 ? `\n  and ${bad.length - 20} more` : '';
    fail(bad[0].code, bad.length === 1 ? bad[0].text : `${bad.length} faults in the cues:\n  ${bad.slice(0, 20).map(b => b.text).join('\n  ')}${more}`);
  }
  return checked;
}

/** Ordinary text segments; no subtitle recognition task, effect resource, or baked media. */
export function opCaptions(doc, op, context = {}) {
  const name = op.name ?? 'suheil';
  if (!/^[\w.-]{1,80}$/.test(name)) fail('CAPTION_NAME', 'Use a stable alphanumeric name.');
  const duration = principalEndUs(doc, context.projectDir, context.shared?.preserved?.next) / 1e6;
  const cues = validateCaptionCues(op.cues, duration);
  const language = op.language || 'ar';
  const fingerprint = hash({name, cues, language, profile:'suheil-native-v1'});
  const trackName = `captions:${name}`;
  // Every caption layer counts, whoever wrote it: an SRT import or CapCut's auto-captions under
  // new ones is the double-captions failure the gate refuses.
  const existing = doc.tracks.filter(t => isCaptionTrack(doc, t));
  let replaced = null;
  if (existing.length) {
    const track = existing[0];
    if (existing.length === 1 && track.name === trackName) {
      const marker = `${trackName}:${fingerprint}:${ownedDigest(doc,track)}`;
      if (track.segments.length && track.segments.every(s => s.desc === marker)) return {changed:0, unchanged:true, name};
    }
    if (!op.replace) {
      fail('CAPTION_CONFLICT', `Caption layers already exist or were edited: ${captionTrackList(doc, existing)}. `
        + 'Keep them, or run `capcutctl captions --replace` to swap every caption layer for the new words '
        + '(hand corrections on them are lost).');
    }
    replaced = removeCaptionTracks(doc, existing);
  }
  // One style for every word, Arabic or English (2026-10-11: "I want the English captions to
  // match the Arabic ones"). Changa covers Latin, so Latin words no longer fall back to Arial.
  const font = CAPTION_FONT;
  if (!fs.existsSync(font.path)) fail('CAPTION_FONT_MISSING', font.path);
  const template = loadPreset('motion').text;
  const sourceTrack = template.tracks.find(t => t.type === 'text');
  const sourceText = template.materials.texts[0];
  const mint = key => seededId(op.__seed || fingerprint, `${trackName}:${key}`);
  const track = {...structuredClone(sourceTrack),id:mint('track'),name:trackName,is_default_name:false,segments:[]};
  const materials = [];
  for (const [i,cue] of cues.entries()) {
    const fontPath = context.projectDir ? localizeMedia(context.projectDir,font.path,undefined,{dryRun:context.dryRun}) : font.path;
    const text = captionDisplayText(cue.text,language);
    const mat = structuredClone(sourceText), seg = structuredClone(sourceTrack.segments[0]);
    mat.id = mint(`text:${cue.id}`);
    houseStyle(mat, text, fontPath);
    Object.assign(mat, {recognize_task_id:'',recognize_text:'',type:'text',language,words:{start_time:[],end_time:[],text:[]}});
    // Match Staging's half-open windows, retaining original timings in command output.
    const start = Math.round(cue.start*1e6);
    const end = Math.min(Math.round(cue.end*1e6),i+1<cues.length ? Math.round(cues[i+1].start*1e6)-1000 : Infinity);
    if (end <= start) fail('CAPTION_TIMING', `Cue ${cue.id} has no drawable window.`);
    Object.assign(seg,{id:mint(`segment:${cue.id}`),material_id:mat.id,extra_material_refs:[],
      target_timerange:{start,duration:end-start},source_timerange:null,common_keyframes:[],keyframe_refs:[],
      render_index:14000+doc.tracks.length,track_render_index:doc.tracks.length,caption_info:null,enable_video_mask:false});
    seg.clip.scale={x:1,y:1}; seg.clip.transform={x:0,y:(cue.position-50)/50};
    seg.clip.rotation=0; seg.clip.alpha=1;
    materials.push(mat); track.segments.push(seg);
  }
  (doc.materials.texts ||= []).push(...materials); doc.tracks.push(track);
  const marker = `${trackName}:${fingerprint}:${ownedDigest(doc,track)}`;
  for (const seg of track.segments) seg.desc = marker;
  return {changed:cues.length,name,track:track.id,editable:true,nativeVerified:false,...(replaced ? {replaced} : {}),
    warning:'Native font/stroke pixel parity and Arabic playback still require CapCut visual review.'};
}

/* ---------------- placement against the face ---------------- */

const secs = us => (us || 0) / 1e6;
const r2 = n => Math.round(n * 100) / 100;
const startS = s => secs(s.target_timerange?.start);
const endS = s => secs((s.target_timerange?.start || 0) + (s.target_timerange?.duration || 0));
/** Bottom-percent position (5–85) ↔ CapCut's transform.y, and its centre in px from the top. */
const yOf = position => (position - 50) / 50;
const centreOf = y => 960 - y * 960;
const POSITION_PROPS = new Set(['KFTypePositionX', 'KFTypePositionY']);

/** The bottom line of the caption on a full face: its words end above the platform's own text (y 1500). */
export const HOUSE_POSITION = 27;
/** The lowest and highest caption positions that stay out of the platform's bottom text and top bar. */
export const SAFE_POSITIONS = [26, 81];
/**
 * How far down a full-face clip a caption may not start: the chin plus half a caption. Measured on 1,691 words in 85
 * finished videos: the chin sits at 0.62–0.73 of the clip height, 0.67 in the middle. The place of the chin in one
 * video is not known here, so a word is on the face for sure only above ON_FACE: below it, somebody has to look.
 */
const CHIN = 0.70, ON_FACE = 0.655;
/** Where the split line runs: a third of the way down since 24 Dec 2026, the middle in older drafts. */
const splitSeam = ty => (ty <= -0.35 ? 960 : 640);
const seamPosition = ty => Math.round(100 - splitSeam(ty) / 19.2);
/** The caption position of the split line under a moment, or null when no face clip is there. */
export function seamPositionAt(doc, t, context = captionContext(doc)) {
  const face = context?.faces.find(f => startS(f) <= t && t < endS(f));
  return face ? seamPosition(face.clip?.transform?.y ?? 0) : null;
}

const layoutKey = (layout, scale, y) => `${layout}:${Math.round(scale * 100)}:${Math.round(y * 100)}`;
/**
 * Where the face is, at timeline second `at`: a zoom moves the chin. `band` is what a caption may not touch. Under a seam
 * bar (its centre `seam`) the face is the lower part of a split, also when the clip only slides down there on keyframes.
 */
function faceLayout(face, { seam = null, at = null } = {}) {
  const ty = face.clip?.transform?.y ?? 0, sc = face.clip?.scale?.y ?? 1;
  const layout = ty >= 0.2 ? 'split-top' : ty <= -0.1 || seam != null ? 'split' : 'full';
  if (layout === 'split-top') return { layout, band: [0, 930], sure: null, scale: sc, key: layoutKey(layout, sc, ty) };
  const { y: top, h } = clipBox(face, { width: 1080, height: 1920 }, null, at);
  const band = [layout === 'split' ? (seam ?? splitSeam(ty)) + 30 : top + 0.10 * h, top + CHIN * h], sure = top + ON_FACE * h;
  return { layout, band, sure, scale: sc, key: layoutKey(layout, sc, ty) };
}

/** The principal faces and the full-frame scenes, read once per document. With `everyTake`, every clip that may be the face counts as one. */
export function captionContext(doc, projectDir = null, { everyTake = false } = {}) {
  const principal = talkingTrack(doc);
  if (!principal) return null;
  // Only a scene or a recording over the whole frame covers the face; a transparent overlay (a slab) does not.
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  // A seam that somebody drew by hand. Our own bar (layout:seam-bar) is a full picture with the line inside: splitSeam knows where.
  const seams = allSegments(doc).map(({ segment }) => segment).filter(s => /^seam\b/.test(s.desc || '') && videos.has(s.material_id));
  // A face clip at alpha 0 (picture off under a full-frame shot) shows no face, so no caption can cover it.
  const face = faceClips(doc, principal, videos, { everyTake });
  return { faces: (principal.track.segments || []).filter(s => clipOpacity(s, principal.track) > 0 && face.has(s)), covered: hiddenFromAbove(doc, principal.index, face, { videos, projectDir, everyTake }),
    seam: t => {
      const bar = seams.find(s => startS(s) <= t && t < endS(s));
      if (!bar) return null;
      const { y, h } = clipBox(bar, videos.get(bar.material_id), doc.canvas_config, t);   // a bar that slides in rests outside the frame
      return y > 0 ? y + h / 2 : null;
    } };
}

/**
 * Where a caption word sits against the face under it. Full face: the head fills about
 * 10–70% of the clip height, so a caption belongs between the chin and y 1500 (position 26-27). Split
 * with the face below the seam: the caption rides the seam, never inside the face half.
 * Null when no face is under the word; `covered` when a full-frame scene hides the face.
 */
export function captionPlacement(doc, segment, context = captionContext(doc)) {
  if (!context) return null;
  const t = (startS(segment) + endS(segment)) / 2;
  const face = context.faces.find(f => startS(f) <= t && t < endS(f));
  if (!face) return null;
  if (context.covered(t)) return { t, face, covered: true };
  const y = segment.clip?.transform?.y ?? 0;
  const cy = centreOf(y);
  const { layout, band, sure, scale } = faceLayout(face, { seam: context.seam(t), at: t });
  return { t, face, layout, band, scale, y, covered: false, onFace: cy > band[0] && cy < band[1], near: sure != null && cy >= sure && cy < band[1] };
}

/** The position a word on this face belongs at, or null when no house position clears it. */
function clearPosition({ layout, band, face }) {
  if (layout === 'split') return seamPosition(face?.clip?.transform?.y ?? 0);
  if (layout !== 'full') return 50;
  for (const position of [HOUSE_POSITION, SAFE_POSITIONS[0]]) {
    const cy = centreOf(yOf(position));
    if (!(cy > band[0] && cy < band[1])) return position;
  }
  return null;
}

/** A word that crosses a change of face layout, with how much of it sits on each side. */
function layoutStraddle(context, segment) {
  const a = startS(segment), b = endS(segment);
  for (let i = 1; i < context.faces.length; i++) {
    const cut = startS(context.faces[i]);
    if (!(cut > a + 1e-6 && cut < b - 1e-6)) continue;
    if (faceLayout(context.faces[i - 1]).key === faceLayout(context.faces[i]).key) continue;
    return { cut, before: cut - a, after: b - cut };
  }
  return null;
}

/**
 * The face inside a circle that moves, as shares of the canvas width at clip scale 1, from the
 * clip's centre. Measured on two real exports: the detected face box was 427-513 px wide and
 * sat about 84 px above the centre (1080 px canvas).
 */
const MOVING_FACE = { half: 0.24, up: 0.315, down: 0.16 };
const FRAME_S = 1 / 30;
const MOVE_KEEP_SHARE = 0.5;
const MOVE_KEEP_MIN_S = 0.12;

/** Half the width and height of a caption word: the house style, about 48 px a letter. */
export function wordHalf(doc, segment) {
  const material = (doc.materials?.texts || []).find(m => m.id === segment.material_id);
  let text = '';
  try { text = JSON.parse(material?.content || '{}').text || ''; } catch { /* plain content */ }
  const scale = segment.clip?.scale?.x ?? 1;
  return { w: Math.max(70, [...text].length * 24) * scale, h: 65 * scale };
}

/**
 * The time a circle face that shrinks or grows on keyframes passes over a caption word, or null.
 * The resting circle is clear of the captions; the path between a split face and the circle is
 * not (two real exports, 2026-12-12 and 13: the word sat on the mouth for about 0.2 s).
 * `face` is null between faces. Returns timeline seconds, frame by frame.
 */
export function circleMoveOverWord(doc, segment, context = captionContext(doc)) {
  if (!context) return null;
  const W = Number(doc.canvas_config?.width) || 1080, H = Number(doc.canvas_config?.height) || 1920;
  const a = startS(segment), b = endS(segment);
  const word = wordHalf(doc, segment);
  const x = W / 2 + (segment.clip?.transform?.x ?? 0) * W / 2, y = H / 2 - (segment.clip?.transform?.y ?? 0) * H / 2;
  let from = null, to = null;
  for (const face of context.faces) {
    const fa = startS(face), fb = endS(face);
    if (fb <= a || fa >= b) continue;
    const keys = property => (face.common_keyframes || []).find(k => k.property_type === property)?.keyframe_list;
    const tracks = [['KFTypeScaleX', face.clip?.scale?.x ?? 1], ['KFTypePositionX', face.clip?.transform?.x ?? 0], ['KFTypePositionY', face.clip?.transform?.y ?? 0]]
      .map(([property, rest]) => [[...(keys(property) || [])].sort((p, q) => p.time_offset - q.time_offset), rest]);
    if (!tracks.some(([k]) => new Set(k.map(p => p.values?.[0])).size > 1)) continue;
    if (coveringLayout(doc, (fa + fb) / 2, { track: { segments: [face] } }) !== 'circle') continue;
    const source = face.source_timerange?.start || 0, speed = Number(face.speed) || 1;
    for (let n = Math.ceil(Math.max(a, fa) / FRAME_S - 1e-3); n * FRAME_S < Math.min(b, fb) - 1e-3; n++) {
      const t = n * FRAME_S;
      if (context.covered(t)) continue;
      const [scale, tx, ty] = tracks.map(([k, rest]) => keyframeValue(k, source + (t - fa) * speed * 1e6, rest));
      const cx = W / 2 + tx * W / 2, cy = H / 2 - ty * H / 2, unit = W * scale;
      if (Math.abs(cx - x) >= word.w + MOVING_FACE.half * unit) continue;
      if (y + word.h <= cy - MOVING_FACE.up * unit || y - word.h >= cy + MOVING_FACE.down * unit) continue;
      from ??= t; to = t + FRAME_S;
    }
  }
  // One frame of contact cannot be seen, and the face box is an estimate.
  return from == null || to - from < 1.5 * FRAME_S ? null : { from: Math.max(a, from), to: Math.min(b, to) };
}

/**
 * Caption words the platforms cover: their box reaches under the bottom text or into the top bar.
 * A word is about 160 px tall at scale 1 with its outline. The tail of a letter may stick out: at a centre of y 1450,
 * 5 of 111 words of a finished video passed y 1500, by 26 px at most. The export is measured (`zone_overlap_fail`
 * in tools/xray_text.py). Every track the gate calls captions counts.
 */
const TAIL_PX = 32;
export function captionsUnderPlatform(tracks, zones = null) {
  const top = zones ? Math.max(0, ...zones.filter(z => z.y === 0 && z.w >= 1080).map(z => z.h)) : 290;
  const bottom = zones ? Math.min(1920, ...zones.filter(z => z.y > 0 && z.y + z.h >= 1920).map(z => z.y)) : 1500;
  const out = [];
  for (const track of tracks) {
    for (const segment of track.segments || []) {
      const cy = centreOf(segment.clip?.transform?.y ?? 0), half = 80 * (segment.clip?.scale?.y ?? 1);
      const low = cy + half > bottom + TAIL_PX;
      if (low || cy - half < top - TAIL_PX) out.push({ t: r2(startS(segment)), y: Math.round(cy), where: low ? 'bottom text' : 'top bar' });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const CLAMP_SHARE = 0.7;
const CLAMP_MIN_S = 0.08;

/**
 * Re-derive caption positions after the layout changed under them. Only words on the face or under
 * the platform's own text move: a split face takes the seam, a full face the line under the chin (27, else 26). Lower is
 * under the platform's own text, so a punched-in face that leaves no room is reported: move the
 * face up or zoom less. Words with position keyframes, and words over a full-frame scene that the
 * platforms do not cover, are left alone. `clamp` trims a word that straddles a layout cut
 * to the side that holds ≥70% of it, when ≥80ms remain; without it the word is reported.
 * `clamp` also shows a word only before or after a moving circle face passes over it, when at
 * least half of the word and 120ms remain. A shorter word goes to another house line (67, 50 or 27)
 * when that line is clear, else it is reported.
 */
export function opCaptionsReposition(doc, op = {}, context = {}) {
  const ctx = captionContext(doc, context.projectDir, { everyTake: true });
  const tracks = (doc.tracks || []).filter(t => t.type === 'text' && (t.name || '').startsWith('captions:'));
  if (!tracks.length) fail('CAPTION_NONE', 'No captions:* track to reposition.');
  const moved = [], unresolved = [], straddling = [], trimmed = [], keyframed = [], underMove = [];
  const settle = segment => {
    const place = captionPlacement(doc, segment, ctx);
    const onFace = place && !place.covered && place.onFace;
    if (!onFace && !captionsUnderPlatform([{ segments: [segment] }]).length) return;
    const free = !place || place.covered || coveringLayout(doc, place.t, { track: { segments: [place.face] } }) === 'circle';
    const position = free && !onFace ? HOUSE_POSITION : clearPosition(place);
    const lands = position != null && { ...segment, clip: { ...segment.clip, transform: { y: yOf(position) } } };
    if (!lands || captionsUnderPlatform([{ segments: [lands] }]).length) {
      unresolved.push({ t: r2(place?.t ?? startS(segment)), layout: place?.layout ?? 'none', scale: place?.scale ?? null });
      return;
    }
    segment.clip ||= {};
    segment.clip.transform = { ...(segment.clip.transform || { x: 0 }), y: yOf(position) };
    moved.push({ t: r2(startS(segment)), layout: place?.layout ?? 'none', from: r2(place?.y ?? segment.clip?.transform?.y ?? 0), to: yOf(position), position });
  };
  for (const track of tracks) {
    const marker = stampState(doc, track);
    for (const segment of track.segments || []) {
      if ((segment.common_keyframes || []).some(k => POSITION_PROPS.has(k.property_type) && (k.keyframe_list || []).length)) {
        keyframed.push(r2(startS(segment)));
        continue;
      }
      if (ctx) {
        const straddle = layoutStraddle(ctx, segment);
        if (straddle) {
          const tt = segment.target_timerange, total = straddle.before + straddle.after;
          const keepBefore = straddle.before / total >= CLAMP_SHARE && straddle.before >= CLAMP_MIN_S;
          const keepAfter = straddle.after / total >= CLAMP_SHARE && straddle.after >= CLAMP_MIN_S;
          const row = { t: r2(startS(segment)), cut: r2(straddle.cut) };
          if (op.clamp && (keepBefore || keepAfter)) {
            const cutUs = Math.round(straddle.cut * 1e6);
            if (keepBefore) tt.duration = cutUs - tt.start;
            else { tt.duration = tt.start + tt.duration - cutUs; tt.start = cutUs; }
            trimmed.push({ ...row, kept: keepBefore ? 'before' : 'after' });
          } else straddling.push({ ...row, clampable: keepBefore || keepAfter });
        }
      }
      settle(segment);
      const pass = circleMoveOverWord(doc, segment, ctx);
      if (!pass) continue;
      const tt = segment.target_timerange, a = startS(segment), b = endS(segment);
      const before = pass.from - a, after = b - pass.to, kept = Math.max(before, after);
      const row = { t: r2(a), from: r2(pass.from), to: r2(pass.to) };
      if (op.clamp && kept >= MOVE_KEEP_MIN_S && kept / (b - a) >= MOVE_KEEP_SHARE) {
        const endUs = tt.start + tt.duration;
        if (after >= before) tt.start = Math.round(pass.to * 1e6);
        tt.duration = (after >= before ? endUs : Math.round(pass.from * 1e6)) - tt.start;
        trimmed.push({ ...row, kept: after >= before ? 'after' : 'before', circleMove: true });
        continue;
      }
      // Too short to trim: another house line (the new seam, the old seam or the line under the chin), when that is clear.
      const y = segment.clip?.transform?.y ?? 0;
      const other = [67, 50, HOUSE_POSITION].find(position => {
        const trial = { ...segment, clip: { ...segment.clip, transform: { x: 0, ...segment.clip?.transform, y: yOf(position) } } };
        return yOf(position) !== y && !circleMoveOverWord(doc, trial, ctx) && !captionPlacement(doc, trial, ctx)?.onFace;
      });
      if (op.clamp && other != null) {
        segment.clip = { ...segment.clip, transform: { x: 0, ...segment.clip?.transform, y: yOf(other) } };
        moved.push({ t: r2(a), layout: 'circle-move', from: r2(y), to: yOf(other), position: other });
      } else underMove.push({ ...row, clampable: other != null || (kept >= MOVE_KEEP_MIN_S && kept / (b - a) >= MOVE_KEEP_SHARE) });
    }
    if (marker) restamp(doc, track, marker);
  }
  return { changed: moved.length + trimmed.length, moved, unresolved, straddling, trimmed, keyframed, underMove,
    ...((straddling.length || underMove.length) && !op.clamp ? { hint: 'words straddle a layout cut or sit under a moving circle face; --clamp trims them to one side' } : {}) };
}

/** The generation marker on a still-untouched captions track: `NAME:fingerprint:digest`. */
function stampState(doc, track) {
  const desc = track.segments?.[0]?.desc || '';
  if (!desc.startsWith(`${track.name}:`) || !track.segments.every(s => s.desc === desc)) return null;
  const rest = desc.slice(track.name.length + 1);
  const at = rest.lastIndexOf(':');
  if (at < 0 || rest.slice(at + 1) !== ownedDigest(doc, track)) return null;   // already hand-edited
  return { fingerprint: rest.slice(0, at) };
}

/** Keep an untouched track recognisable, so an identical `captions` run stays a no-op. */
function restamp(doc, track, { fingerprint }) {
  const marker = `${track.name}:${fingerprint}:${ownedDigest(doc, track)}`;
  for (const segment of track.segments) segment.desc = marker;
}

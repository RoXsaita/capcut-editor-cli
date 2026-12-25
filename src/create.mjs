import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CapcutError, DEFAULT_ROOT, LIVE_FILE_NAMES, PRESET_PARK_GAP_US, activeStage, assertCapcutClosed,
  clone, copyTree, loadPreset, readJson, resolveProject, shq, stableJson, uuid, localizeMedia,
  requireBinary, withProjectLock
} from './core.mjs';
import { STATE_DIR } from './native.mjs';
import { assertOrigin, stampOrigin } from './origin.mjs';
import { annotateMediaSource } from './add.mjs';
import { cloneDraft } from './stage.mjs';

/**
 * A new project is a literal duplicate of the branded preset with the name changed —
 * exactly what CapCut's own "duplicate" does. Anything cleverer (rebuilding the
 * skeleton, minting fresh ids) produces a project that passes every structural check
 * and still will not open.
 */
export const DEFAULT_TEMPLATE = 'Preset 3';

/** ~94MB of per-project mask cache. Nothing references it; CapCut recreates it. */
const SKIP_COPY = new Set(['matting', '.capcutctl', 'draft_info.BACKUP_prewrite.json']);

/**
 * What `new --from` carries out of the source's .capcutctl: the sidecars that describe the MEDIA
 * the copy now holds (where each file came from, rl2 traces, the index, alpha checks). Never the
 * edit's own state — history, locks, stage markers, build/review/verify/oracle records — which
 * belongs to the source and would make the copy claim work it has not had done.
 */
const CARRIED_SIDECARS = new Set(['media-map.json', 'meta-ledger.json', 'rl2', '.video-index', 'alpha-cache.json']);

function skipForCopy(rel) {
  if (rel === 'matting' || rel.startsWith('matting/') || rel === 'draft_info.BACKUP_prewrite.json') return true;
  if (!rel.startsWith('.capcutctl/')) return false;
  return !CARRIED_SIDECARS.has(rel.split('/')[1]);
}

export function parseScenes(spec) {
  const out = [];
  // a real A-roll cut is dozens of scenes; accept @file as well as an inline list
  if (typeof spec === 'string' && spec.startsWith('@')) spec = fs.readFileSync(spec.slice(1), 'utf8').trim();
  for (const raw of String(spec).split(',').map(s => s.trim()).filter(Boolean)) {
    const [range, source, extra] = raw.split('@');
    const values = range.split(':');
    const [a, b] = values.map(Number);
    if (extra != null || values.length !== 2 || values.some(v => !v.trim())
        || !Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a) {
      throw new CapcutError(`Bad scene "${raw}". Use START:END in seconds, e.g. 0:6 or 0:6@122.4.`, { code: 'BAD_SCENES', exitCode: 2 });
    }
    const src = source == null ? a : Number(source);
    if (source?.trim() === '' || !Number.isFinite(src) || src < 0) throw new CapcutError(`Bad source offset in "${raw}".`, { code: 'BAD_SCENES', exitCode: 2 });
    const scene = { start: Math.round(a * 1e6), duration: Math.round((b - a) * 1e6), source: Math.round(src * 1e6) };
    if (!Object.values(scene).every(Number.isSafeInteger) || scene.duration <= 0) {
      throw new CapcutError(`Bad scene "${raw}": times must fit positive microsecond precision.`, { code: 'BAD_SCENES', exitCode: 2 });
    }
    out.push(scene);
  }
  if (!out.length) throw new CapcutError('Bad scenes: provide at least one START:END range.', { code: 'BAD_SCENES', exitCode: 2 });
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].start + out[i - 1].duration) {
      throw new CapcutError('Scenes overlap; they must be in order and disjoint.', { code: 'BAD_SCENES', exitCode: 2 });
    }
  }
  return out;
}

/** Still images CapCut imports as `photo` materials (measured on real drafts). */
export const STILL_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
/** CapCut's own duration for a photo material: 3 hours, in microseconds. */
export const STILL_DURATION_US = 10800000000;

export function isStillImage(file) {
  return STILL_EXTENSIONS.has(path.extname(String(file || '')).toLowerCase());
}

/**
 * A still's upright size. Phones store portrait shots as landscape pixels plus EXIF
 * Orientation 5-8; CapCut records the rotated size (4000x3000 + 6 → 3000x4000).
 */
function probeStill(file) {
  const out = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_frames', '-read_intervals', '%+#1',
    '-show_entries', 'frame=width,height:frame_tags=Orientation', '-of', 'json', file
  ], { encoding: 'utf8' }));
  const frame = out.frames?.[0] || {};
  const orientation = Number(String(frame.tags?.Orientation || '1').trim());
  const [width, height] = [Number(frame.width), Number(frame.height)];
  if (!width || !height) throw new Error('incomplete probe');
  const turned = orientation >= 5 && orientation <= 8;
  return { width: turned ? height : width, height: turned ? width : height, duration: STILL_DURATION_US, still: true };
}

export function probeMedia(file) {
  requireBinary('ffprobe', 'reading a media file\'s dimensions and duration');
  try {
    if (isStillImage(file)) return probeStill(file);
    const out = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:stream_side_data=rotation', '-show_entries', 'format=duration',
      '-of', 'json', file
    ], { encoding: 'utf8' }));
    const stream = out.streams?.[0] || {};
    const [width, height, duration] = [Number(stream.width), Number(stream.height), Number(out.format?.duration)];
    if (!width || !height || !duration) throw new Error('incomplete probe');
    // Phone video stores landscape pixels plus a ±90° display matrix; CapCut records the
    // upright size (1920x1080 at -90 → 1080x1920).
    const rotation = Math.abs(Number((stream.side_data_list || []).find(s => s.rotation != null)?.rotation || 0)) % 180;
    const turned = rotation === 90;
    return { width: turned ? height : width, height: turned ? width : height, duration: Math.round(duration * 1e6) };
  } catch {
    throw new CapcutError(
      `Could not probe ${path.basename(file)} with ffprobe. Pass --width, --height and `
      + '--media-duration (seconds) instead.',
      { code: 'PROBE_FAILED', exitCode: 2 }
    );
  }
}

/**
 * Materialise the bundled skeleton as a throwaway template directory.
 *
 * A Mac without a draft called `Preset 3` has nothing to copy the document SHAPE from, which is
 * every fresh install. `presets/blank-draft.json` is that shape: a real CapCut draft
 * with its identity, media, materials and segments removed and only the track shells and
 * CapCut-owned defaults left. Nothing is invented here either — it was harvested, then
 * stripped.
 */
const throwaway = [];
process.once('exit', () => { for (const dir of throwaway) fs.rmSync(dir, { recursive: true, force: true }); });

function materialiseBlankTemplate() {
  const skeleton = loadPreset('blank-draft');
  const doc = clone(skeleton);
  delete doc.segmentTemplate;
  delete doc.videoMaterialTemplate;
  const timelineId = uuid();
  doc.id = timelineId;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-blank-'));
  throwaway.push(dir);
  const write = (target, value) => {
    fs.mkdirSync(target, { recursive: true });
    for (const file of LIVE_FILE_NAMES) fs.writeFileSync(path.join(target, file), stableJson(value));
  };
  write(dir, doc);
  write(path.join(dir, 'Timelines', timelineId), clone(doc));
  fs.writeFileSync(path.join(dir, 'Timelines', 'project.json'),
    stableJson({ main_timeline_id: timelineId, timelines: [{ id: timelineId }] }));
  return dir;
}

const emptied = ({ noPreset }) => noPreset ? `none: no draft called "${DEFAULT_TEMPLATE}" here, so it starts from an empty timeline` : 'none (--blank)';

/** The draft to copy: --from, else the user's own preset draft, else null. */
function pickTemplate(root, from) {
  if (from) {
    // The live folder, never its stage: the copy is registered and has to stand on its own.
    const source = resolveProject(from, root, { live: true });
    if (activeStage(source)) {
      throw new CapcutError(`${path.basename(source)} has an active stage; \`capcutctl stage commit\` (or discard) it before copying it with --from.`,
        { code: 'STAGE_ACTIVE', exitCode: 2 });
    }
    return source;
  }
  const dir = path.join(root, DEFAULT_TEMPLATE);
  return fs.existsSync(path.join(dir, 'draft_info.json')) ? dir : null;
}

/** The preset, file by file (cloned where big), without its mask cache or capcutctl state. */
function duplicate(from, to) {
  copyTree(from, to, { filter: rel => !SKIP_COPY.has(rel), followSymlinks: true });
  fs.mkdirSync(path.join(to, 'matting'), { recursive: true });
}

/**
 * `--from` copies a real edit: its localized media and sidecars carry over and every path in it
 * moves to the copy. A plain duplicate left the copy playing the source's Resources (gone the
 * day the source is deleted) and lost the media map that says where each file came from.
 */
function duplicateDraft(from, to) {
  cloneDraft(from, to, { extraSkip: skipForCopy });
  fs.mkdirSync(path.join(to, 'matting'), { recursive: true });
}

/**
 * Document GROUPS, not loose files: the root draft and each timeline, each with its
 * .bak and .tmp mirrors. Every mirror in a group must be written from ONE edited
 * document — editing each file separately mints different ids and the mirrors drift.
 */
function docGroups(projectDir) {
  const dirs = [projectDir];
  const timelines = path.join(projectDir, 'Timelines');
  if (fs.existsSync(timelines)) {
    for (const entry of fs.readdirSync(timelines, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(path.join(timelines, entry.name));
    }
  }
  return dirs
    .map(dir => ({ dir, files: LIVE_FILE_NAMES.map(n => path.join(dir, n)).filter(f => fs.existsSync(f)) }))
    .filter(g => g.files.length);
}

/**
 * Root and timeline are separate documents that must receive IDENTICAL ids. A plain
 * uuid() per document silently desynchronises them, so ids come from one pre-drawn
 * pool replayed in the same order for every document.
 */
function idPool() {
  const drawn = [];
  let i = 0;
  return {
    next() { if (i >= drawn.length) drawn.push(uuid()); return drawn[i++]; },
    reset() { i = 0; }
  };
}

const segmentsOf = doc => (doc.tracks || []).flatMap(t => t.segments || []);

/** Slide the preset's own content so it starts at `startUs` (parked leftover, not the video's ending). */
function shiftContent(doc, startUs) {
  const segs = segmentsOf(doc);
  if (!segs.length) return 0;
  const delta = startUs - Math.min(...segs.map(s => s.target_timerange.start));
  if (!delta) return 0;
  for (const s of segs) {
    s.target_timerange.start += delta;
    if (s.render_timerange?.duration) s.render_timerange.start = (s.render_timerange.start || 0) + delta;
  }
  doc.duration = (doc.duration || 0) + delta;
  return delta;
}

const LOOK_KINDS = new Set([
  'common_mask', 'video_effects', 'material_animations',
  'filters', 'adjusts', 'effects', 'chromas', 'hsl', 'transitions'
]);

function pickSegmentTemplate(doc) {
  const all = (doc.tracks || []).filter(t => t.type === 'video').flatMap(t => t.segments || []);
  if (!all.length) throw new CapcutError('Template project has no video segment to model on.', { code: 'NO_TEMPLATE', exitCode: 2 });
  const kind = new Map();
  for (const [k, v] of Object.entries(doc.materials || {})) {
    if (Array.isArray(v)) for (const m of v) if (m?.id) kind.set(m.id, k);
  }
  const clean = s => !(s.extra_material_refs || []).some(r => LOOK_KINDS.has(kind.get(r)));
  const plain = s => s.enable_video_mask === false && s.clip?.scale?.x === 1 && !s.clip?.transform?.x && !s.clip?.transform?.y;
  return all.find(s => plain(s) && clean(s)) || all.find(clean) || all[0];
}

/** Add the new footage to the scenes, on a track in front of the preset's content. */
function parseCanvas(spec) {
  const m = String(spec).match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (!m) throw new CapcutError('--canvas expects WIDTHxHEIGHT, e.g. 1080x1920.', { code: 'BAD_CANVAS', exitCode: 2 });
  const width = Number(m[1]), height = Number(m[2]);
  if (![width, height].every(v => Number.isSafeInteger(v) && v > 0)) throw new CapcutError('--canvas dimensions must be positive finite integers.', { exitCode: 2 });
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const d = gcd(width, height);
  return { width, height, ratio: `${width / d}:${height / d}` };
}

function addScenes(doc, mediaPath, probe, scenes, ids, templates = {}, context = {}) {
  const matTemplate = templates.matTemplate
    || (doc.materials?.videos || []).find(m => m.type === 'video')
    || { type: 'video', crop_scale: 1 };
  const segTemplate = templates.segTemplate || pickSegmentTemplate(doc);
  const kind = new Map();
  for (const bucket of [templates.materials, doc.materials]) {
    for (const [k, v] of Object.entries(bucket || {})) {
      if (Array.isArray(v)) for (const m of v) if (m?.id) kind.set(m.id, k);
    }
  }

  const material = clone(matTemplate);
  material.id = ids.next();
  material.path = mediaPath;
  material.material_name = path.basename(mediaPath);
  material.local_material_id = '';
  material.width = probe.width;
  material.height = probe.height;
  material.duration = probe.duration;
  stampOrigin(material, context.origin);
  annotateMediaSource(material, null, context.source, mediaPath, context, context.origin);
  (doc.materials.videos ||= []).push(material);

  const segments = scenes.map((scene, i) => {
    const segment = clone(segTemplate);
    segment.id = ids.next();
    segment.material_id = material.id;
    segment.source_take_id = material.source_take_id;
    segment.target_timerange = { start: scene.start, duration: scene.duration };
    segment.source_timerange = { start: scene.source, duration: scene.duration };
    segment.clip = { scale: { x: 1, y: 1 }, rotation: 0, transform: { x: 0, y: 0 }, flip: { horizontal: false, vertical: false }, alpha: 1 };
    segment.enable_video_mask = false;
    segment.volume = 1;
    segment.speed = 1;
    segment.keyframe_refs = [];
    segment.common_keyframes = [];
    if (segment.render_timerange?.duration) segment.render_timerange = { start: scene.start, duration: scene.duration };
    segment.render_index = 2;
    segment.desc = `scene ${i + 1}`;
    // structure only — never inherit the preset's mask/blur/animation
    segment.extra_material_refs = (segTemplate.extra_material_refs || []).flatMap(ref => {
      const k = kind.get(ref);
      if (!k || LOOK_KINDS.has(k)) return [];
      const copied = clone(
        (doc.materials[k] || []).find(m => m.id === ref)
        || (templates.materials?.[k] || []).find(m => m.id === ref)
      );
      if (!copied) return [];
      copied.id = ids.next();
      if (copied.bind_segment_id) copied.bind_segment_id = segment.id;
      if (copied.type === 'speed') Object.assign(copied, { speed: 1, mode: 0, curve_speed: null });
      (doc.materials[k] ||= []).push(copied);
      return [copied.id];
    });
    return segment;
  });

  const shell = clone((doc.tracks || []).find(t => t.type === 'video') || { type: 'video' });
  const track = clone(shell);
  Object.assign(track, { id: ids.next(), flag: 2, attribute: 0, name: 'content', segments });
  doc.tracks.push(track);
  doc.tracks.forEach((t, i) => (t.segments || []).forEach(sg => { sg.track_render_index = i; }));
  return doc.tracks.length - 1;
}

/** CapCut's list of projects, or null when this drafts folder has none. */
function readLibrary(root) {
  const file = path.join(root, 'root_meta_info.json');
  if (!fs.existsSync(file)) return null;
  const meta = readJson(file);
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || (meta.all_draft_store != null && !Array.isArray(meta.all_draft_store))) {
    throw new CapcutError('Invalid draft registry.', { code: 'INVALID_REGISTRY' });
  }
  meta.all_draft_store ||= [];
  return meta;
}

/** Put a changed list in place; the one before it stays as .bak_capcutctl. */
function writeLibrary(root, meta) {
  const file = path.join(root, 'root_meta_info.json'), staged = `${file}.capcutctl-staged`;
  const fd = fs.openSync(staged, 'w');
  try {
    try { fs.writeFileSync(fd, stableJson(meta)); } finally { fs.closeSync(fd); }
    readJson(staged);
    fs.copyFileSync(file, `${file}.bak_capcutctl`);
    fs.renameSync(staged, file);
  } finally { fs.rmSync(staged, { force: true }); }
}

/**
 * Read, change and write the list, one command at a time on this Mac. Several `new` that waited for the same
 * export wake up together, and a project that another one overwrote is not in CapCut's list. A drafts
 * folder without a list needs no lock: an agent in a sandbox makes one, and cannot write to the home folder.
 */
const withLibrary = (root, work) => (fs.existsSync(path.join(root, 'root_meta_info.json')) ? withProjectLock(STATE_DIR(), work) : work());

/** Drop every entry of `projectDir` from the list; returns how many there were. */
function dropEntries(meta, projectDir) {
  const before = meta?.all_draft_store.length || 0;
  if (meta) meta.all_draft_store = meta.all_draft_store.filter(e => path.resolve(e.draft_fold_path || '') !== path.resolve(projectDir));
  return before - (meta?.all_draft_store.length || 0);
}

export function registerDraft(root, projectDir, name, draftId, durationUs) {
  return withLibrary(root, () => {
    const meta = readLibrary(root);
    if (!meta) return { registered: false };
    const store = meta.all_draft_store;
    const now = Date.now() * 1000;
    const template = store.find(e => e.draft_fold_path?.endsWith(path.sep + DEFAULT_TEMPLATE)) || store[0] || {};
    dropEntries(meta, projectDir);
    meta.all_draft_store.push({
      ...clone(template),
      draft_name: name,
      draft_fold_path: projectDir,
      draft_root_path: root,
      draft_id: draftId,
      draft_cover: path.join(projectDir, 'draft_cover.jpg'),
      draft_json_file: path.join(projectDir, 'draft_info.json'),
      tm_duration: durationUs,
      tm_draft_create: now,
      tm_draft_modified: now,
      tm_draft_removed: 0
    });
    writeLibrary(root, meta);
    return { registered: true };
  });
}

/**
 * Undo registerDraft: drop `projectDir`'s library entry (the folder is the caller's business).
 * For a copy that failed after it was registered, so CapCut never lists a draft with no folder.
 */
export function unregisterDraft(root, projectDir) {
  return withLibrary(root, () => {
    const meta = readLibrary(root), unregistered = dropEntries(meta, projectDir);
    if (unregistered) writeLibrary(root, meta);
    return { unregistered };
  });
}

export function createProject(name, options = {}) {
  const root = options.root ? path.resolve(options.root) : DEFAULT_ROOT;
  assertCapcutClosed({ forceRunning: options.forceRunning || options.dryRun });
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
    throw new CapcutError('Project name must be nonempty and must not contain path separators.', { exitCode: 2 });
  }

  const projectDir = path.join(root, name);
  if (fs.existsSync(projectDir)) {
    throw new CapcutError(`${projectDir} already exists. Pick another name or delete it first.`, { code: 'PROJECT_EXISTS', exitCode: 2 });
  }
  const preset = pickTemplate(root, options.from), templateDir = preset || materialiseBlankTemplate();
  if (!preset && !options.blank) options = { ...options, blank: true, noPreset: true };

  let probe = null;
  let origin = null;
  let originalMedia = null;
  let scenes = [];
  if (options.media) {
    const media = path.resolve(options.media);
    if (!fs.existsSync(media)) throw new CapcutError(`Media not found: ${media}`, { code: 'MISSING_SOURCE', exitCode: 2 });
    probe = (options.width && options.height && options.duration)
      ? { width: Number(options.width), height: Number(options.height), duration: Math.round(Number(options.duration) * 1e6) }
      : probeMedia(media);
    if (![probe.width, probe.height, probe.duration].every(v => Number.isSafeInteger(v) && v > 0)) {
      throw new CapcutError('Media dimensions and duration must be finite and positive.', { code: 'BAD_MEDIA_METADATA', exitCode: 2 });
    }
    scenes = options.scenes ? parseScenes(options.scenes) : [{ start: 0, duration: probe.duration, source: 0 }];
    for (const s of scenes) {
      if (s.source + s.duration > probe.duration) {
        throw new CapcutError(
          `Scene at ${s.start / 1e6}s reads source ${s.source / 1e6}..${(s.source + s.duration) / 1e6}s but the media is only ${(probe.duration / 1e6).toFixed(2)}s long.`,
          { code: 'BAD_SCENES', exitCode: 2 }
        );
      }
    }
    // The talking head is the timeline's clock; a pre-framed or scratchpad A-roll poisons every
    // scene hung off it. Same contract as clip.add, checked before the draft is registered.
    // The canvas is not built yet, so use the requested one (or the 1080x1920 default).
    const requestedCanvas = parseCanvas(options.canvas || '1080x1920');
    origin = assertOrigin({
      file: media, width: probe.width, height: probe.height,
      canvas: [requestedCanvas.width, requestedCanvas.height], label: 'new --media', projectDir,
      generated: options.generated === true, derivedFrom: options.derivedFrom || null,
      derivedOffset: options.derivedOffset, allowEphemeral: options.allowEphemeral === true,
    });
    options.media = media;
    originalMedia = media;
  }

  if (options.newTimelineId) {
    throw new CapcutError(
      '--new-timeline-id is not supported: CapCut will not open a project whose draft id does not match the timeline folder.',
      { code: 'UNSUPPORTED_FLAG', exitCode: 2 });
  }
  const canvas = options.canvas ? parseCanvas(options.canvas) : null;
  const fps = options.fps != null ? Number(options.fps) : null;
  if (fps != null && (!Number.isFinite(fps) || !(fps > 0))) throw new CapcutError('--fps must be finite and positive.', { exitCode: 2 });

  if (options.dryRun) {
    return {
      project: projectDir, template: templateDir, media: options.media || null, created: false, dryRun: true,
      blank: Boolean(options.blank), canvas, fps, ...(options.blank ? { carriedOver: emptied(options) } : {}),
      scenes: scenes.map(s => ({ start: s.start / 1e6, end: (s.start + s.duration) / 1e6, source: s.source / 1e6 }))
    };
  }

  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(projectDir);
  try {
    if (options.from) duplicateDraft(templateDir, projectDir);
    else duplicate(templateDir, projectDir);
    if (options.media && options.localize !== false) {
      options.media = localizeMedia(projectDir, options.media);
    }
    return finishCreate(projectDir, { name, root, templateDir, options, probe, scenes, canvas, fps, origin, originalMedia });
  } catch (error) {
    try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

function finishCreate(projectDir, { name, root, templateDir, options, probe, scenes, canvas, fps, origin, originalMedia }) {
  const contentUs = scenes.length ? Math.max(...scenes.map(s => s.start + s.duration)) : 0;
  let contentTrack = null;
  let shifted = 0;
  let durationUs = 0;
  let has = {};
  const ids = idPool();
  const staged = [];
  const transactionId = uuid();
  for (const group of docGroups(projectDir)) {
    const doc = readJson(group.files[0]);
    doc.name = name;
    // Capture templates BEFORE --blank wipes them. --blank --media used to empty
    // every video segment and then die in pickSegmentTemplate, leaving the folder.
    const templates = {};
    try {
      templates.segTemplate = clone(pickSegmentTemplate(doc));
      templates.matTemplate = clone((doc.materials?.videos || []).find(m => m.type === 'video') || { type: 'video', crop_scale: 1 });
      templates.materials = clone(doc.materials || {});
    } catch {
      // The bundled skeleton has no segments to model on — it carries the two templates
      // explicitly instead, harvested from a real draft the same way. Without this,
      // `new --blank --media … --scenes …` on a machine with no drafts died here.
      const skeleton = loadPreset('blank-draft');
      if (skeleton?.segmentTemplate && skeleton?.videoMaterialTemplate) {
        templates.segTemplate = clone(skeleton.segmentTemplate);
        templates.matTemplate = clone(skeleton.videoMaterialTemplate);
        templates.materials = clone(doc.materials || {});
      } else if (scenes.length) {
        throw new CapcutError('Template project has no video segment to model on.', { code: 'NO_TEMPLATE', exitCode: 2 });
      }
    }
    if (options.blank) {
      const main = (doc.tracks || []).filter(t => t.flag === 0).map(t => ({ ...clone(t), segments: [] }));
      const overlayShell = (doc.tracks || []).find(t => t.type === 'video' && t.flag === 2)
        || (doc.tracks || []).find(t => t.type === 'video');
      // Only keep an empty overlay lane when nothing else will make one. `addScenes` always
      // pushes its own track called 'content', so keeping this shell too left every --blank
      // project with a stray empty 'content' lane sitting above the real one in CapCut.
      const overlay = overlayShell && !scenes.length
        ? [{ ...clone(overlayShell), segments: [], flag: 2, attribute: 0, name: overlayShell.name || 'content' }]
        : [];
      doc.tracks = [...main, ...overlay];
      doc.materials = Object.fromEntries(Object.entries(doc.materials || {}).map(([k, v]) => [k, Array.isArray(v) ? [] : v]));
      doc.duration = 0;
    }
    if (scenes.length) {
      if (!options.blank) shifted = shiftContent(doc, contentUs + PRESET_PARK_GAP_US);
      ids.reset();
      contentTrack = addScenes(doc, options.media, probe, scenes, ids, templates, { projectDir, origin, source: originalMedia });
      doc.duration = Math.max(doc.duration || 0, contentUs);
    }
    if (canvas) {
      doc.canvas_config = { ...(doc.canvas_config || {}), width: canvas.width, height: canvas.height, ratio: canvas.ratio };
    }
    if (fps != null) doc.fps = fps;
    durationUs = doc.duration || 0;
    has = { canvas: clone(doc.canvas_config || null), fps: doc.fps || null };
    const text = stableJson(doc);
    for (const file of group.files) {
      const temp = `${file}.capcutctl-${transactionId}.tmp`;
      fs.writeFileSync(temp, text);
      readJson(temp);
      staged.push({ temp, file });
    }
  }
  for (const item of staged) fs.renameSync(item.temp, item.file);

  const metaFile = path.join(projectDir, 'draft_meta_info.json');
  const draftId = uuid();
  if (fs.existsSync(metaFile)) {
    const meta = readJson(metaFile);
    const now = Date.now() * 1000;
    Object.assign(meta, {
      draft_name: name,
      draft_fold_path: projectDir,
      draft_root_path: root,
      draft_id: draftId,
      tm_duration: durationUs,
      tm_draft_create: now,
      tm_draft_modified: now,
      tm_draft_removed: 0
    });
    if (options.media && Array.isArray(meta.draft_materials)) {
      const bucket = meta.draft_materials.find(b => b.type === 0);
      const sample = bucket?.value?.find(v => v.metetype === 'video');
      if (bucket && !bucket.value.some(v => v.file_Path === options.media)) {
        bucket.value.push({
          ...(sample ? clone(sample) : {}),
          duration: probe.duration, extra_info: path.basename(options.media), file_Path: options.media,
          height: probe.height, width: probe.width, id: uuid().toLowerCase(), metetype: 'video',
          roughcut_time_range: { duration: probe.duration, start: 0 }, sub_time_range: { duration: -1, start: -1 },
          md5: '', material_color_tag: '', type: 0
        });
      }
    }
    const stagedMeta = `${metaFile}.capcutctl-staged`;
    fs.writeFileSync(stagedMeta, stableJson(meta));
    readJson(stagedMeta);
    fs.renameSync(stagedMeta, metaFile);
  }

  fs.mkdirSync(path.join(projectDir, '.capcutctl'), { recursive: true });
  // A copy of a real edit keeps its content end, content track and parked range: the timeline
  // is the same one, and a null contentEnd made every later command treat the parked endcard
  // as content.
  let inherited = null;
  if (options.from && !scenes.length && !options.blank) {
    try { inherited = readJson(path.join(templateDir, '.capcutctl', 'created.json')); } catch { inherited = null; }
    if (!inherited || typeof inherited !== 'object' || Array.isArray(inherited)) inherited = null;
  }
  fs.writeFileSync(path.join(projectDir, '.capcutctl', 'created.json'), stableJson(inherited
    ? { ...inherited, template: path.basename(templateDir) }
    : {
      template: path.basename(templateDir),
      contentTrack,
      preserved: scenes.length && !options.blank
        ? { start: contentUs + PRESET_PARK_GAP_US, end: durationUs }
        : null,
      contentEnd: scenes.length ? contentUs : null
    }));

  const registration = registerDraft(root, projectDir, name, draftId, durationUs);
  return {
    project: projectDir,
    template: templateDir,
    media: options.media || null,
    contentTrack,
    scenes: scenes.map(s => ({ start: s.start / 1e6, end: (s.start + s.duration) / 1e6, source: s.source / 1e6 })),
    carriedOver: options.blank ? emptied(options) : `preset content shifted by ${(shifted / 1e6).toFixed(3)}s`,
    duration: durationUs / 1e6,
    ...has,
    created: true,
    ...registration,
    ...(registration.registered ? {} : { note: 'CapCut has no list of projects in this folder yet: open CapCut once, and look for the project there.' })
  };
}

/**
 * Delete a draft the way CapCut does: move it to .recycle_bin and drop its registry
 * entry. Doing this by hand means `rm -rf` plus a hand-edited root_meta_info.json —
 * unrecoverable, and one slip corrupts the whole draft library.
 */
export function removeProject(name, options = {}) {
  const root = options.root ? path.resolve(options.root) : DEFAULT_ROOT;
  assertCapcutClosed({ forceRunning: options.forceRunning || options.dryRun });
  const projectDir = resolveProject(name, root, { live: true });
  const label = path.basename(projectDir);
  if (path.resolve(projectDir) === path.resolve(root)) {
    throw new CapcutError('refusing to remove the drafts root itself.', { exitCode: 2 });
  }

  const bin = path.join(root, '.recycle_bin');
  let dest = path.join(bin, label);
  for (let n = 2; fs.existsSync(dest); n++) dest = path.join(bin, `${label} (${n})`);

  const removedEntries = options.dryRun ? dropEntries(readLibrary(root), projectDir) : withLibrary(root, () => {
    // Read before anything moves: with a broken list, nothing is removed.
    const meta = readLibrary(root), dropped = dropEntries(meta, projectDir);
    fs.mkdirSync(bin, { recursive: true });
    fs.renameSync(projectDir, dest);
    try { if (dropped) writeLibrary(root, meta); }
    catch (error) {
      try { fs.renameSync(dest, projectDir); }
      catch (rollbackError) {
        throw new CapcutError(`Registry update failed; draft remains at ${dest}: ${rollbackError.message}`,
          { code: 'REMOVE_ROLLBACK_FAILED', details: { cause: error.message, recycled: dest } });
      }
      throw error;
    }
    return dropped;
  });
  return { removed: projectDir, recycled: dest, registryEntriesRemoved: removedEntries,
           dryRun: Boolean(options.dryRun), restore: `mv ${shq(dest)} ${shq(projectDir)}` };
}

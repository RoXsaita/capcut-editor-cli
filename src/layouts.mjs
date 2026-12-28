import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { faceClips, isNamedFace, principalTrack, talkingTrack } from './polish.mjs';
import { isOwnLabel } from './repair.mjs';
import { assertOrigin, neutralVideoMaterial, stampOrigin } from './origin.mjs';
import { setSpeed } from './pace.mjs';
import { besideProfile, profileValue } from './profile.mjs';
import { blurredBackgrounds, isBlurEffect } from './house-rules.mjs';
import { CAMERA_PROPERTIES, maskVisibleRow } from './add.mjs';
import { indexVerdict } from './video-index.mjs';
import { isBrollSegment } from './broll-lint.mjs';
import { canvasShare, clipBox, clipOpacity, fillsCanvas } from './mograph-geometry.mjs';
import { execFileSync } from 'node:child_process';
import {
  CapcutError, clone, seededId, allSegments, selectSegments, loadProject, loadWorkingDoc, loadPreset,
  expandHome, localizeMedia, stableJson, assetSearchRoots, preservedRange,
  cloneExtraRefs, endWithFile, placeBetween, removeUnreferencedMaterials, sanitizeName
} from './core.mjs';

/**
 * Root and active timeline are edited as separate documents, so every generated
 * id must be a pure function of (transaction seed, stable key) — never random —
 * or the two documents drift apart. Segment ids are identical across documents,
 * which makes them safe keys.
 */
let SEED = null;
const mint = key => seededId(SEED, key);

/**
 * Private copies of `refs` (a template segment's extras) for a new segment cut from it: speed,
 * mask, canvas and the rest each get their own seeded id, so editing one piece's speed or mask
 * never edits its siblings'. Ids are a function of (seed, new id, position), so a rerun reuses
 * them instead of pushing duplicates.
 */
function cloneExtrasFor(doc, template, newId, refs = template.extra_material_refs || []) {
  return cloneExtraRefs(doc, { id: template.id, extra_material_refs: refs }, newId, SEED,
    { key: position => `screen:extra:${newId}:${position}` });
}

export function presets() {
  return loadPreset('layouts');
}

/** Indigo rect around an 80% centred rl2 window recording. Source of truth: presets/layouts.json screenRecording. */
export function screenRecordingFrame() {
  const g = presets().screenRecording;
  if (!g?.frame?.clip) throw new CapcutError('layouts.json is missing screenRecording.frame', { code: 'MISSING_PRESET' });
  return g;
}

/**
 * The indigo frame for a recording of this size. CapCut fits the recording inside the canvas
 * and the preset scales it to 0.8, so the card is (w,h)*k0*0.8 on screen; the frame keeps the
 * preset's measured margins around it (pixelGeometry: indigoFrame minus screen). The preset's
 * own bytes are kept for the rl2 720x1050 window it was measured on.
 */
export function screenFrameClip(width, height, canvas = [1080, 1920]) {
  const screen = screenRecordingFrame();
  const w = Number(width), h = Number(height);
  const [W, H] = canvas.map(Number);
  if (!(w > 0 && h > 0 && W > 0 && H > 0)) return clone(screen.frame.clip);
  if (Math.abs((w / h) / (screen.source.width / screen.source.height) - 1) <= 0.005) return clone(screen.frame.clip);
  const k0 = Math.min(W / w, H / h);
  const dispW = w * k0 * screen.recording.clip.scale.x;
  const dispH = h * k0 * screen.recording.clip.scale.y;
  const g = screen.pixelGeometry;
  const clip = clone(screen.frame.clip);
  clip.scale = {
    x: (dispW + (g.indigoFrame.width - g.screen.width)) / W,
    y: (dispH + (g.indigoFrame.height - g.screen.height)) / H,
  };
  return clip;
}

/** The card is for portrait window captures; a landscape one floats in it with bands. */
export function assertPortraitWindow(width, height, label = 'layout screen') {
  const w = Number(width), h = Number(height);
  if (w > 0 && h > 0 && w / h > 1) {
    throw new CapcutError(
      `${label}: ${w}x${h} is a landscape capture; the framed card is for a portrait window. Place it with `
      + '`capcutctl add`, and frame it in the split: capcutctl layout broll --at SECONDS --track N --row R --scale S.',
      { code: 'SCREEN_NEEDS_PORTRAIT_WINDOW', exitCode: 2, details: { width: w, height: h } });
  }
}

// Wrapped, not aliased: core.mjs imports this module, so the binding is still
// in its TDZ while this module body runs.
const expand = p => expandHome(p);

const MEDIA_MAP_RELATIVE = path.join('.capcutctl', 'media-map.json');
const RL2_SIDECARS = ['trace.ndjson', 'session.json', 'frames.ndjson', 'change.ndjson'];

function canonicalMediaPath(value) {
  const expanded = expand(value);
  const resolved = path.resolve(expanded || '');
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

function safeArtifactName(value) {
  return String(value || 'take').replace(/[^a-zA-Z0-9._-]/g, '_') || 'take';
}

/** Stable identity for the source take, independent of the localized destination filename. */
export function sourceTakeId(source) {
  return `rl2-${crypto.createHash('sha256').update(canonicalMediaPath(source)).digest('hex').slice(0, 20)}`;
}

function atomicWrite(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.capcutctl-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx');
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd != null) try { fs.closeSync(fd); } catch {}
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function retireLegacyRl2Sidecar(projectDir, takeDir, destination) {
  const legacy = path.join(projectDir, '.capcutctl', 'rl2', safeArtifactName(path.basename(takeDir)));
  if (path.resolve(legacy) === path.resolve(destination) || !fs.existsSync(legacy)) return;
  // core.localizeMedia from older transaction hosts copied into this basename-only folder.
  // Retire it only when its copied trace/session still matches this source, so an unrelated
  // hand-kept legacy take is not removed while we migrate the current material.
  const copied = RL2_SIDECARS.filter(name => fs.existsSync(path.join(legacy, name)));
  const matching = copied.length > 0 && copied.every(name => {
    const from = path.join(takeDir, name), old = path.join(legacy, name);
    return fs.existsSync(from) && Buffer.from(fs.readFileSync(from)).equals(Buffer.from(fs.readFileSync(old)));
  });
  if (!matching) return;
  for (const name of copied) {
    try { fs.unlinkSync(path.join(legacy, name)); } catch {}
  }
  try { fs.rmdirSync(legacy); } catch {}
}

function readMediaMap(projectDir) {
  const file = path.join(projectDir, MEDIA_MAP_RELATIVE);
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    // A truncated map must not make a draft unreadable. The next atomic write replaces it.
    return {};
  }
}

/**
 * Persist provenance by material id. The whole map is replaced atomically, so a transcript
 * lookup never observes half a record after localize/relink. `paths` keeps compatibility with
 * the original direct `{localizedPath: originalPath}` map shape.
 */
export function persistMaterialSourceMapping(projectDir, {
  materialId, localizedPath, originalPath, sourceTakeId: takeId = null,
  origin = null, derivedFromPath = null, derivedFromOffset = null,
} = {}) {
  if (!projectDir || !materialId || !localizedPath || !originalPath) return null;
  const localized = canonicalMediaPath(localizedPath);
  const original = canonicalMediaPath(originalPath);
  if (localized === original && origin !== 'derived') return null;
  const file = path.join(projectDir, MEDIA_MAP_RELATIVE);
  const map = readMediaMap(projectDir);
  map.version = 1;
  map.materials = map.materials && typeof map.materials === 'object' && !Array.isArray(map.materials)
    ? map.materials : {};
  map.paths = map.paths && typeof map.paths === 'object' && !Array.isArray(map.paths)
    ? map.paths : {};
  const stableTakeId = takeId || sourceTakeId(original);
  map.materials[materialId] = {
    id: materialId,
    material_id: materialId,
    localizedPath: localized,
    localized_path: localized,
    originalPath: original,
    original_path: original,
    sourceTakeId: stableTakeId,
    source_take_id: stableTakeId,
    // What the origin contract decided at import: 'capture' (an original recording),
    // 'generated' (a render with no editable source), or 'derived' (pre-processed, with the
    // real original named). `doctor` needs this to know which lost origins are repairable.
    origin: origin || null,
    derived_from_path: derivedFromPath || null,
    derived_from_offset: derivedFromOffset ?? null,
  };
  map.paths[localized] = original;
  atomicWrite(file, stableJson(map));
  return file;
}

/**
 * Record where a localized material came from: the media map and, for rl2 takes, the trace
 * sidecar. Written as soon as the media is copied rather than after the draft commits — the
 * copy itself survives a rollback, so provenance for it is never wrong, and both writes are
 * atomic and idempotent so a retried operation cannot leave a half record.
 */
export function recordMediaProvenance(context, record = {}) {
  if (!context?.projectDir || context.dryRun) return null;
  const source = record.originalPath || record.sourcePath;
  const localized = record.localizedPath || record.destination;
  if (!record.materialId || !source || !localized
    || (canonicalMediaPath(source) === canonicalMediaPath(localized) && record.origin !== 'derived')) return null;
  const normalized = {
    ...record,
    projectDir: context.projectDir,
    originalPath: canonicalMediaPath(source),
    localizedPath: canonicalMediaPath(localized),
    sourceTakeId: record.sourceTakeId || sourceTakeId(source),
    origin: record.origin || null,
    derivedFromPath: record.derivedFromPath || null,
    derivedFromOffset: record.derivedFromOffset ?? null,
  };
  persistMaterialSourceMapping(context.projectDir, normalized);
  persistRl2TakeSidecar(context.projectDir, normalized);
  return normalized;
}

/**
 * Copy an RL2 trace beside the draft under a collision-safe, source-derived directory. The
 * session gets the same identity as the material, which lets polish associate two takes that
 * share both `screen.mp4` and their human-readable take-directory basename.
 */
export function persistRl2TakeSidecar(projectDir, {
  originalPath, localizedPath, materialId, sourceTakeId: takeId = null
} = {}) {
  if (!projectDir || !originalPath || !materialId) return null;
  const source = canonicalMediaPath(originalPath);
  const takeDir = path.dirname(source);
  if (!fs.existsSync(path.join(takeDir, 'trace.ndjson'))) return null;
  const identity = takeId || sourceTakeId(source);
  const safeIdentity = identity.replace(/[^a-zA-Z0-9_-]/g, '');
  const name = `${safeArtifactName(path.basename(takeDir))}__${safeIdentity}`;
  const destination = path.join(projectDir, '.capcutctl', 'rl2', name);
  fs.mkdirSync(destination, { recursive: true });
  for (const sidecar of RL2_SIDECARS) {
    const from = path.join(takeDir, sidecar);
    if (!fs.existsSync(from)) continue;
    atomicWrite(path.join(destination, sidecar), fs.readFileSync(from));
  }
  let session = {};
  const sessionFile = path.join(destination, 'session.json');
  try {
    const value = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) session = value;
  } catch {}
  const metadata = {
    source_take_id: identity,
    sourceTakeId: identity,
    source_path: source,
    original_path: source,
    localized_path: localizedPath ? canonicalMediaPath(localizedPath) : null,
    material_id: materialId,
  };
  session.capcutctl = { ...(session.capcutctl && typeof session.capcutctl === 'object' ? session.capcutctl : {}), ...metadata };
  atomicWrite(sessionFile, stableJson(session));
  atomicWrite(path.join(destination, 'take.json'), stableJson(metadata));
  retireLegacyRl2Sidecar(projectDir, takeDir, destination);
  return destination;
}

function ensureMaterialArray(doc, kind) {
  if (!Array.isArray(doc.materials[kind])) doc.materials[kind] = [];
  return doc.materials[kind];
}

function materialById(doc) {
  const map = new Map();
  for (const [kind, values] of Object.entries(doc.materials || {})) {
    if (!Array.isArray(values)) continue;
    for (const value of values) if (value?.id) map.set(value.id, { kind, value });
  }
  return map;
}

/** Renumber track_render_index so it always mirrors the track's position. */
export function renumberTracks(doc) {
  doc.tracks.forEach((track, index) => {
    for (const segment of track.segments || []) segment.track_render_index = index;
  });
}

/**
 * Insert an empty video overlay track at `index`, cloning the shell of an
 * existing overlay track so we never invent CapCut track structure.
 */
export function insertOverlayTrack(doc, index, id) {
  const template = (doc.tracks || []).find(t => t.type === 'video' && t.flag === 2)
    || (doc.tracks || []).find(t => t.type === 'video');
  if (!template) throw new CapcutError('layout: project has no video track to model a new overlay track on.', { code: 'NO_TRACK_TEMPLATE' });
  const track = clone(template);
  track.id = id || mint(`track:${index}`);
  track.segments = [];
  track.flag = 2;
  track.attribute = 0;
  doc.tracks.splice(index, 0, track);
  renumberTracks(doc);
  return track;
}

/**
 * Is `file` the layout picture `name`, or a copy of it in a project? `localizeMedia` names a copy `FOLDER__NAME`, and
 * `FOLDER__NAME__1a2b3c4d` when the project already has another picture of that name: a bar with a new colour.
 */
const isAsset = (file, name) => Boolean(file) && (path.basename(file) === name
  || path.basename(file).replace(/__[0-9a-f]{8}(_\d+)?(?=\.\w+$)/, '').endsWith(`__${sanitizeName(name)}`));

const usesAsset = (doc, segment, name) => isAsset((doc.materials?.videos || []).find(m => m.id === segment.material_id)?.path, name);

/** Locate the asset on disk, preferring a copy already referenced by the project. */
function resolveAsset(doc, basename, projectDir) {
  const used = (doc.materials?.videos || []).find(material => isAsset(material.path, basename));
  if (used) return used.path;
  const roots = [
    path.join(projectDir, 'Resources'),
    ...assetSearchRoots(presets().assetSearchPaths || []),
  ];
  for (const root of roots) {
    const direct = path.join(root, basename);
    if (fs.existsSync(direct)) return direct;
  }
  throw new CapcutError(
    `layout: asset "${basename}" not found. Searched the project's materials and: ${roots.join(', ')}\n`
    + 'The overlays the built-in layouts need ship in the package\'s assets/ directory, so this '
    + 'normally cannot happen — check that install did not drop it. To use your own artwork, put a '
    + 'file of this name in a directory named by $CAPCUTCTL_ASSET_DIR.',
    { code: 'ASSET_NOT_FOUND' }
  );
}

/** Reuse the project's existing material for this asset, or mint one from the template. */
function ensurePhotoMaterial(doc, basename, { projectDir, dryRun }) {
  const existing = (doc.materials?.videos || []).find(m => isAsset(m.path, basename));
  if (existing) return existing.id;
  // The project gets its own copy, like any other media: CapCut may refuse a file outside the draft, and this folder can move.
  const source = resolveAsset(doc, basename, projectDir || '.');
  const file = projectDir ? localizeMedia(projectDir, source, undefined, { dryRun }) : source;
  const material = clone(presets().photoMaterialTemplate);
  material.id = mint(`asset:${basename}`);
  material.path = file;
  material.material_name = basename;
  material.local_material_id = '';
  ensureMaterialArray(doc, 'videos').push(material);
  return material.id;
}

/**
 * The clear background behind a circle or screen card: the profile's sharp room plate
 * (brand.background.plate), cover-fit to the canvas, opaque, no effect.
 *
 * Never a blurred copy of the face. 2026-10-11: "never ever put the blurry background … delete
 * the blurry background, and always add the clear one." Returns null when the profile names no
 * plate or the file is missing, and the caller then adds NO background rather than a blur.
 */
export function clearBackgroundPlate(doc, template, { id, target, renderIndex, desc, projectDir = null }) {
  const raw = profileValue('brand.background.plate');
  if (!raw) return null;
  let file = besideProfile(raw);
  if (!fs.existsSync(file)) return null;
  if (projectDir) file = localizeMedia(projectDir, file);
  let material = (doc.materials?.videos || []).find(m => m.path === file && m.type === 'photo');
  if (!material) {
    const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', file], { encoding: 'utf8' }));
    const s = out.streams?.[0] || {};
    material = clone(presets().photoMaterialTemplate);
    material.id = mint(`asset:background:${path.basename(file)}`);
    material.path = file;
    material.material_name = path.basename(file);
    material.local_material_id = '';
    material.width = Number(s.width) || material.width;
    material.height = Number(s.height) || material.height;
    ensureMaterialArray(doc, 'videos').push(material);
  }
  const cc = doc.canvas_config || {};
  const [W, H] = [cc.width || 1080, cc.height || 1920];
  // CapCut scale 1 fits the picture inside the canvas; cover-fit is the ratio of the two fits.
  const fitW = W / material.width, fitH = H / material.height;
  const cover = Math.max(fitW, fitH) / Math.min(fitW, fitH);
  const plate = clone(template);
  plate.id = id;
  plate.material_id = material.id;
  plate.target_timerange = clone(target);
  plate.source_timerange = { start: 0, duration: target.duration };
  plate.clip = { scale: { x: cover, y: cover }, transform: { x: 0, y: 0 }, rotation: 0,
    flip: { horizontal: false, vertical: false }, alpha: 1 };
  plate.render_index = renderIndex;
  plate.desc = desc;
  plate.volume = 0;
  plate.enable_video_mask = false;
  plate.extra_material_refs = [];
  plate.speed = 1;
  return plate;
}

/** Attach (or retune) a mask on a segment so it matches the preset exactly. */
function applyMask(doc, segment, maskTemplate, config) {
  const index = materialById(doc);
  const bound = (segment.extra_material_refs || [])
    .map(id => index.get(id))
    .find(item => item?.kind === 'common_mask' || item?.value?.type === 'mask');
  if (bound) {
    const keep = bound.value.id;
    const fresh = clone(maskTemplate);
    fresh.id = keep;
    fresh.config = clone(config);
    Object.keys(bound.value).forEach(k => delete bound.value[k]);
    Object.assign(bound.value, fresh);
  } else {
    const mask = clone(maskTemplate);
    mask.id = mint(`${segment.id}:mask`);
    mask.config = clone(config);
    ensureMaterialArray(doc, 'common_mask').push(mask);
    segment.extra_material_refs = [...(segment.extra_material_refs || []), mask.id];
  }
  segment.enable_video_mask = true;
}

/** Build an overlay segment (seam bar / white ring) covering `subject`'s span. */
function buildOverlaySegment(doc, subject, spec, context) {
  const segment = clone(spec.segmentTemplate);
  segment.id = mint(`${subject.id}:${spec.role}`);
  segment.material_id = ensurePhotoMaterial(doc, spec.asset, context);
  segment.target_timerange = clone(subject.target_timerange);
  segment.source_timerange = { start: 0, duration: subject.target_timerange.duration };
  segment.clip = clone(spec.clip);
  segment.render_index = (subject.render_index || 0) + (spec.renderIndexOffset || 1);
  segment.extra_material_refs = [];
  segment.desc = `layout:${spec.role}`;
  if (spec.ownerId) segment.screen_recording_id = spec.ownerId;
  if (spec.mask) applyMask(doc, segment, spec.maskTemplate, spec.mask);
  else segment.enable_video_mask = false;
  return segment;
}

/**
 * Find (or create) a track ABOVE `subjectTrackIndex` that can hold overlays for
 * `range` without colliding. Returns { track, index, created }.
 */
function overlayTrackFor(doc, subjectTrackIndex, range, role, asset) {
  const want = `layout:${role}`;
  const isOurs = s => s.desc === want || usesAsset(doc, s, asset);   // the second: an overlay built by hand
  // A track is usable when nothing FOREIGN overlaps the span. Overlapping
  // overlays we own (or that already use this asset) get replaced, not duplicated.
  const usable = i => {
    const track = doc.tracks[i];
    if (!track || track.type !== 'video') return false;
    return !(track.segments || []).some(s => {
      const a = s.target_timerange;
      const hits = a.start < range.start + range.duration && range.start < a.start + a.duration;
      return hits && !isOurs(s);
    });
  };
  // 1. a track already dedicated to this exact role
  for (let i = subjectTrackIndex + 1; i < doc.tracks.length; i++) {
    if (!usable(i)) continue;
    const segs = doc.tracks[i].segments || [];
    if (segs.length && segs.every(isOurs)) return { track: doc.tracks[i], index: i, created: false };
  }
  // 2. an empty overlay track
  for (let i = subjectTrackIndex + 1; i < doc.tracks.length; i++) {
    if (usable(i) && (doc.tracks[i].segments || []).length === 0) return { track: doc.tracks[i], index: i, created: false };
  }
  const at = doc.tracks.length;
  const track = insertOverlayTrack(doc, at, mint(`overlaytrack:${role}`));
  track.name = `layout-${role}`;
  return { track, index: at, created: true };
}

export function opLayoutApply(doc, op, context = {}) {
  SEED = op.__seed || null;
  const config = presets();
  const layout = config.layouts[op.layout];
  if (!layout) {
    throw new CapcutError(
      `layout.apply: unknown layout "${op.layout}". Known: ${Object.keys(config.layouts).join(', ')}`,
      { code: 'UNKNOWN_LAYOUT' }
    );
  }
  const found = selectSegments(doc, op.selector || {});
  if (!found.length) {
    if (op.optional === true) return { changed: 0, skipped: true };
    throw new CapcutError(`layout.apply: no segments matched ${JSON.stringify(op.selector)}.`, { code: 'SELECTOR_EMPTY' });
  }
  if (found.length > 1 && op.all !== true) {
    throw new CapcutError(`layout.apply: selector matched ${found.length} segments; add "all": true.`, { code: 'SELECTOR_AMBIGUOUS' });
  }
  const targets = op.all ? found : found.slice(0, 1);
  const overlays = [];
  let clearedCameraKeys = 0;
  const masks = new Set((doc.materials?.common_mask || []).map(m => m.id));
  for (const entry of targets) {
    const subject = entry.segment;
    restoreScreenHiddenPrincipal(subject);
    // The old layout's camera keys are absolute values for ITS framing: a split-screen push
    // replayed on a circle renders the face ~5x too large. Alpha and volume keys are not
    // framing and stay. Re-applying the same layout keeps a deliberate focus move.
    const prev = currentLook(doc, subject, masks);
    if (prev !== op.layout && (subject.common_keyframes || []).length) {
      const before = subject.common_keyframes.length;
      subject.common_keyframes = subject.common_keyframes.filter(group => !CAMERA_PROPERTIES.has(group.property_type));
      clearedCameraKeys += before - subject.common_keyframes.length;
    }
    subject.clip = clone(layout.subject.clip);
    subject.uniform_scale = { on: true, value: 1.0 };
    // The subject's desc is the editor's label (or empty), never a layout tag: every `layout:*`
    // desc reads as a plate everywhere else, and removeOverlaysOver below deletes plates. A tag an
    // older version wrote is cleared; the style lives in a side field (CapCut drops it on save,
    // which is fine — the mask is the durable record, currentLook reads that).
    if (String(subject.desc || '').startsWith('layout:') && subject.desc !== SCREEN_RECORDING_DESC) subject.desc = '';
    subject.capcutctl_layout = op.layout;
    if (layout.subject.mask) applyMask(doc, subject, layout.subject.maskTemplate, layout.subject.mask);
    else removeMask(doc, subject);
    // Always strip other-role plates on this span (seam-bar, white-ring, blur).
    // Switching split ↔ circle used to stack both because overlays are keyed by role.
    removeOverlaysOver(doc, entry.trackIndex, subject.target_timerange, subject.id);

    if (layout.overlay && op.overlay !== false) {
      const slot = overlayTrackFor(doc, entry.trackIndex, subject.target_timerange, layout.overlay.role, layout.overlay.asset);
      // replace any overlay already covering exactly this span, so re-running is idempotent
      const sameSpan = s => s.target_timerange.start === subject.target_timerange.start
        && s.target_timerange.duration === subject.target_timerange.duration;
      slot.track.segments = (slot.track.segments || [])
        .filter(s => !(sameSpan(s) && ((s.desc || '').startsWith('layout:') || usesAsset(doc, s, layout.overlay.asset))));
      const overlay = buildOverlaySegment(doc, subject, layout.overlay, context);
      slot.track.segments.push(overlay);
      slot.track.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      overlays.push({ id: overlay.id, track: slot.index, created: slot.created });
    }
  }
  pruneEmptyScreenHelperTracks(doc);
  renumberTracks(doc);
  return { changed: targets.length, layout: op.layout, overlays, clearedCameraKeys };
}

/** Detach and delete the mask a previous layout bound to this segment. */
function removeMask(doc, segment) {
  const index = materialById(doc);
  const bound = (segment.extra_material_refs || [])
    .map(id => index.get(id))
    .filter(item => item?.kind === 'common_mask' || item?.value?.type === 'mask');
  if (!bound.length) return;
  const ids = new Set(bound.map(b => b.value.id));
  segment.extra_material_refs = (segment.extra_material_refs || []).filter(r => !ids.has(r));
  // A mask another segment still points at (a sibling cut from the same clip) stays.
  removeUnreferencedMaterials(doc, ids);
}

/** The plates a face layout owns on its span. Anything else with a `layout:` desc is not ours. */
const FACE_LAYOUT_PLATES = new Set(['layout:seam-bar', 'layout:white-ring', 'layout:background-blur']);
const SCREEN_RECORDING_HIDDEN = 'screen_layout_recording_hidden';

/**
 * Drop layout plates on ANY track covering this span (blur sits BELOW the subject). An explicit
 * allowlist, never "any layout:* desc on the same range": that open rule deleted the subject
 * itself when its desc was empty (it had just been tagged layout:<name>) and the screen
 * recording sharing its span. `keepId` (the subject) is never removed.
 *
 * A screen recording whose whole span this is loses its treatment (frame, pip, ring, plate by
 * the owner rule) and is HIDDEN, alpha 0, not deleted: its source window is the editor's work,
 * and an unframed 0.8 card floating over the new layout is never the look. Running
 * `layout.screen` on it again replaces its clip with the preset and shows it.
 */
function removeOverlaysOver(doc, _trackIndex, span, keepId = null) {
  const wholeScreen = allSegments(doc)
    .filter(({ segment }) => segment.id !== keepId && isScreenRecordingSegment(doc, segment)
      && sameRange(segment.target_timerange, span))
    .map(({ segment }) => segment);
  const wholeScreenOwners = new Set(wholeScreen.map(segment => String(segment.id)));
  for (const track of doc.tracks) {
    if (track.type !== 'video') continue;
    track.segments = (track.segments || []).filter(s => s.id === keepId
      || !((FACE_LAYOUT_PLATES.has(s.desc) && sameRange(s.target_timerange, span))
        || (SCREEN_LAYOUT_ROLES.has(s.desc) && wholeScreenOwners.has(String(screenLayerOwner(s))))));
  }
  for (const recording of wholeScreen) {
    recording.clip ||= {};
    recording.clip.alpha = 0;
    recording[SCREEN_RECORDING_HIDDEN] = true;
  }
  return wholeScreen.length;
}

/**
 * Which layout each principal clip SHOULD have — a rule, not a judgement call. If moving
 * picture covers the moment from a lower track, he is sharing the frame: split screen.
 * If nothing does, he is alone in it: full face. Verified against a finished edit, where
 * this reproduces the eight split-screen beats and the two full-face ones exactly.
 */
// Origins that mark a still as footage rather than a frame plate (see origin.mjs).
const FOOTAGE_ORIGINS = new Set(['capture', 'derived']);

/**
 * Still materials that are footage (a before/after photo), not frame plates. The material's own
 * capcutctl_origin is read first; CapCut drops unknown fields when it re-saves a draft, so the
 * project's media-map.json (outside the draft) is the durable record.
 */
export function footageStillIds(doc, projectDir = null) {
  const map = projectDir ? readMediaMap(projectDir).materials || {} : {};
  return new Set((doc.materials?.videos || [])
    .filter(m => m.type && m.type !== 'video'
      && (FOOTAGE_ORIGINS.has(m.capcutctl_origin) || FOOTAGE_ORIGINS.has(map[m.id]?.origin)))
    .map(m => m.id));
}

export function layoutAudit(doc, trackIndex = null, projectDir = null) {
  const { index: pi, track } = principalTrack(doc, trackIndex);
  // Plates are frames and brand art. A photo `add` imported as footage (capcutctl_origin
  // 'capture', or a 'derived' copy of one) is picture: a before/after still under the face
  // is split-screen B-roll.
  const footage = footageStillIds(doc, projectDir);
  const plates = new Set((doc.materials.videos || [])
    .filter(m => m.type && m.type !== 'video' && !footage.has(m.id)).map(m => m.id));
  const masks = new Set((doc.materials.common_mask || []).map(m => m.id));
  const covers = (start, end) => doc.tracks.some((t, i) =>
    i < pi && t.type === 'video' && (t.segments || []).some(s =>
      !plates.has(s.material_id) && !(s.desc || '').startsWith('layout:')
      && s.target_timerange.start < end - 20000
      && s.target_timerange.start + s.target_timerange.duration > start + 20000));
  return [...track.segments]
    .sort((a, b) => a.target_timerange.start - b.target_timerange.start)
    .map(s => {
      const start = s.target_timerange.start, end = start + s.target_timerange.duration;
      const want = covers(start, end) ? 'split-screen' : 'full-face';
      const is = currentLook(doc, s, masks);
      // Circle with B-roll under it should become split-screen. Circle with nothing
      // under it is a look, not a miss — auto must not strip it to full-face.
      const change = is === 'circle' ? want === 'split-screen' : is !== want;
      return { id: s.id, at: Math.round(start / 1000) / 1000, end: Math.round(end / 1000) / 1000,
               brollUnder: covers(start, end), is, want, change };
    });
}

/** Seconds of an empty split or circle half the gate lets through (a seam's slack is not a stretch). */
export const SPLIT_GAP_MIN_RUN = 0.3;
/** With less than this share of the frame in sight, a picture fills nothing: it is a logo, an arrow or a ring, or it lies behind the face. */
const FILL_SHARE = 0.08;

/**
 * Split-screen and circle stretches with nothing behind the face: the other half (or the whole
 * frame around the avatar) shows the canvas or the room plate. A stretch is filled by picture that can be seen
 * there, not by one that lies behind the face itself (25 Dec 2026: a recording left at the centre, 13 black seconds):
 * any video on a track under the face, B-roll above it (isBrollSegment), a still that is not a sig:/layout:/blurred/background plate, or a
 * rendered full-frame mograph scene; a hidden or a tiny one fills nothing. Returns
 * [{ id, look, t, end }] in seconds, gaps of at least `minRun`, merged across clip boundaries.
 * `layout auto` is untouched: this is the gate's question, not the planner's.
 */
export function splitGaps(doc, projectDir = null, { minRun = SPLIT_GAP_MIN_RUN } = {}) {
  let principal;
  try { principal = principalTrack(doc); } catch { return []; }
  const masks = new Set((doc.materials?.common_mask || []).map(m => m.id));
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const blurred = new Set(blurredBackgrounds(doc).map(b => b.id));
  let plateName = null;
  try { const raw = profileValue('brand.background.plate'); plateName = raw ? path.basename(String(raw)) : null; } catch { /* no profile */ }
  const footage = footageStillIds(doc, projectDir);
  const canvas = doc.canvas_config, mid = s => (s.target_timerange.start + s.target_timerange.duration / 2) / 1e6;
  // Where picture has to be: above or below the split line of the face, or anywhere around a circle.
  const open = (seg, look) => {
    const m = videos.get(seg.material_id);
    const cut = look === 'split-screen' && maskVisibleRow(m, (doc.materials?.common_mask || []).find(x => (seg.extra_material_refs || []).includes(x.id)));
    if (!cut) return null;
    const face = clipBox(seg, m, canvas, mid(seg)), line = face.y + face.h * cut.row / m.height;
    const { width: w = 1080, height: h = 1920 } = canvas || {};
    return cut.lower ? { x: 0, y: 0, w, h: line } : { x: 0, y: line, w, h: h - line };
  };
  const seen = ({ segment: s, m }, part) => !(m?.width > 0 && m?.height > 0)
    || [null, mid(s)].some(at => canvasShare(clipBox(s, m, canvas, at), canvas, part) >= FILL_SHARE);
  const pictures = [];
  for (const { track, trackIndex, segment: s } of allSegments(doc)) {
    if (track.type !== 'video' || trackIndex === principal.index || !s.target_timerange || clipOpacity(s, track) <= 0) continue;
    const m = videos.get(s.material_id);
    const desc = String(s.desc || '');
    const scene = Boolean(m?.capcutctl_mograph?.scene);
    const still = Boolean(m && m.type && m.type !== 'video') && !desc.startsWith('sig:') && !desc.startsWith('layout:')
      && !blurred.has(s.id) && !(plateName && path.basename(m.path || '') === plateName);
    // What lies on a track under the face is there to be seen behind it, whatever its name; our own plates and marks are not.
    const behind = trackIndex < principal.index && m?.type === 'video' && !/^(layout:|sig:|polish:|mograph:)/.test(desc) && !blurred.has(s.id);
    if (!(scene || still || behind || footage.has(s.material_id) || isBrollSegment(s, m))) continue;
    pictures.push({ segment: s, m });
  }
  pictures.sort((a, b) => a.segment.target_timerange.start - b.segment.target_timerange.start);
  const raw = [];
  for (const seg of [...(principal.track.segments || [])].sort((a, b) => a.target_timerange.start - b.target_timerange.start)) {
    const look = currentLook(doc, seg, masks);
    if (look !== 'split-screen' && look !== 'circle') continue;
    const a = seg.target_timerange.start, b = a + seg.target_timerange.duration, part = open(seg, look);
    const fills = pictures.map(p => [p.segment.target_timerange.start, p.segment.target_timerange.start + p.segment.target_timerange.duration, p])
      .filter(([x, y, p]) => y > a && x < b && seen(p, part));
    // A mask that opens on keyframes while the face grows to the whole frame needs nothing behind it for that time.
    const m = videos.get(seg.material_id);
    const opens = m?.width > 0 && m?.height > 0 && (seg.common_keyframes || []).some(k => String(k.property_type).startsWith('KFTypeCommonMask'));
    const add = (from, to) => {
      const frame = 1e6 / 30;
      const bare = opens ? Array.from({ length: Math.ceil((to - from) / frame) }, (_, i) => from + i * frame)
        .filter(t => !fillsCanvas(clipBox(seg, m, doc.canvas_config, t / 1e6), doc.canvas_config)) : [from];
      if (bare.length) raw.push({ id: seg.id, look, a: bare[0], b: opens ? Math.min(to, bare.at(-1) + frame) : to });
    };
    let cursor = a;
    for (const [x, y] of fills) {
      if (y <= cursor || x >= b) continue;
      if (x > cursor) add(cursor, x);
      cursor = Math.max(cursor, y);
      if (cursor >= b) break;
    }
    if (cursor < b) add(cursor, b);
  }
  const merged = [];
  for (const g of raw) {
    const last = merged.at(-1);
    if (last && g.a - last.b <= 20000) { last.b = Math.max(last.b, g.b); if (g.look === 'circle') last.look = 'circle'; continue; }
    merged.push({ ...g });
  }
  const r2 = n => Math.round(n * 100) / 100;
  return merged.filter(g => (g.b - g.a) / 1e6 >= minRun - 1e-9)
    .map(g => ({ id: g.id, look: g.look, t: r2(g.a / 1e6), end: r2(g.b / 1e6) }));
}

function currentLook(doc, segment, masks) {
  if (hasLayoutMask(doc, segment, 'split-screen')) return 'split-screen';
  if (hasLayoutMask(doc, segment, 'circle')) return 'circle';
  if ((segment.extra_material_refs || []).some(r => masks.has(r)) && segment.enable_video_mask !== false) {
    return 'split-screen';
  }
  return 'full-face';
}

/** True when the segment carries this layout's exact subject mask config. */
function hasLayoutMask(doc, segment, layoutName) {
  const want = presets().layouts[layoutName]?.subject?.mask;
  if (!want) return false;
  if (segment.enable_video_mask === false) return false;   // disabled leftovers are not a style
  const index = materialById(doc);
  return (segment.extra_material_refs || []).some(id => {
    const item = index.get(id);
    if (!item || (item.kind !== 'common_mask' && item.value?.type !== 'mask')) return false;
    const got = item.value.config || {};
    return Math.abs((got.height ?? -1) - want.height) < 1e-9
      && Math.abs((got.centerY ?? -1) - want.centerY) < 1e-9
      && item.value.resource_type === presets().layouts[layoutName].subject.maskTemplate.resource_type;
  });
}

/** Does a white-ring overlay cover this segment's span? */
function ringCovers(doc, segment) {
  const ring = presets().layouts.circle.overlay;
  return allSegments(doc).some(({ segment: s }) => {
    if (s.desc !== `layout:${ring.role}` && !usesAsset(doc, s, ring.asset)) return false;
    return s.target_timerange.start === segment.target_timerange.start
      && s.target_timerange.duration === segment.target_timerange.duration;
  });
}

export function findCircleScenes(doc) {
  return allSegments(doc)
    .filter(({ segment }) => hasLayoutMask(doc, segment, 'circle') && ringCovers(doc, segment))
    .map(({ segment, trackIndex }) => ({ id: segment.id, trackIndex, range: segment.target_timerange }));
}

/**
 * Delete every blurred copy of the face (house-rules.mjs, blurredBackgrounds) and put the clear
 * room plate in its place: same track, same span, same layer order. Any other blurred clip
 * loses its Blur. Whoever added the blur, nothing behind the talking head stays blurred.
 * Orphaned Blur effect materials go too.
 */
export function clearBlurredBackgrounds(doc, context = {}) {
  const bg = presets().background;
  const all = blurredBackgrounds(doc);
  const found = all.filter(b => b.kind === 'face-copy');
  const replaced = [], removed = [], unblurred = [];
  // By effect id as well as name: a localized CapCut names the effect 模糊, not Blur.
  const blurIds = new Set((doc.materials.video_effects || []).filter(isBlurEffect).map(e => e.id));
  const segmentOf = hit => doc.tracks[hit.trackIndex].segments.find(s => s.id === hit.id);
  for (const hit of all.filter(b => b.kind === 'blurred-video' || b.kind === 'blurred-media')) {
    const seg = segmentOf(hit);
    const before = (seg.extra_material_refs || []).length;
    seg.extra_material_refs = (seg.extra_material_refs || []).filter(id => !blurIds.has(id));
    if (seg.extra_material_refs.length < before) unblurred.push(hit);
  }
  // CapCut's own Background → Blur fill: the canvas material is retyped in place to a plain
  // colour fill (no blur, no image), so every segment keeps a valid ref and nothing is blurred.
  const canvasIds = new Set(all.filter(b => b.kind === 'canvas').flatMap(hit => segmentOf(hit).extra_material_refs || []));
  let canvases = 0;
  for (const canvas of doc.materials.canvases || []) {
    if (canvas.type !== 'canvas_blur' || !canvasIds.has(canvas.id)) continue;
    canvas.type = 'canvas_color';
    canvas.blur = 0;
    canvas.color = '';
    for (const key of ['image', 'image_id', 'image_name', 'album_image']) if (key in canvas) canvas[key] = '';
    canvases++;
  }
  for (const hit of found) {
    const track = doc.tracks[hit.trackIndex];
    const at = track.segments.findIndex(s => s.id === hit.id);
    const old = track.segments[at];
    const plate = clearBackgroundPlate(doc, bg.segmentTemplate, {
      id: mint(`${old.id}:clear`), target: old.target_timerange,
      renderIndex: old.render_index || 0, desc: old.desc || 'layout:background-blur', projectDir: context.projectDir || null });
    if (plate) { track.segments[at] = plate; replaced.push(hit); }
    else { track.segments.splice(at, 1); removed.push(hit); }
  }
  if (found.length || unblurred.length) {
    const used = new Set(allSegments(doc).flatMap(({ segment }) => segment.extra_material_refs || []));
    doc.materials.video_effects = (doc.materials.video_effects || []).filter(e => used.has(e.id) || !isBlurEffect(e));
  }
  // A face copy deleted with no plate to put in its slot leaves its span over black.
  return {
    replaced: replaced.length, removed: removed.length + unblurred.length, canvases, overBlack: removed.length,
    ...(removed.length ? { warnings: [plateWarning(plateStatus(), removed.length)] } : {}),
  };
}

/**
 * Why no room plate resolves, or null when one does. Basename only: the reason is printed and
 * lands in build summaries, and a profile path is personal.
 */
export function plateStatus() {
  const raw = profileValue('brand.background.plate');
  if (!raw) return { ok: false, reason: 'brand.background.plate is not set' };
  const file = besideProfile(raw);
  if (!fs.existsSync(file)) return { ok: false, reason: `${path.basename(file)} not found${/^[~/]/.test(raw) ? '' : ' beside profile.json'}` };
  return { ok: true, reason: null };
}

function plateWarning(status, spans) {
  return `no room plate (${status?.reason || 'unresolved'}): ${spans} span(s) over black — `
    + 'put this video\'s own background under them, a full-frame clip on a lower track, '
    + 'or set brand.background.plate in your profile, then capcutctl layout background';
}

/** The warnings layout ops returned in an applySpec result, once each (every mirror repeats them). */
export function specWarnings(result) {
  const groups = Array.isArray(result?.result) ? result.result : [];
  return [...new Set(groups.flatMap(group => (group?.operations || []).flatMap(op => op?.warnings || [])))];
}

export function opLayoutBackground(doc, op, context = {}) {
  SEED = op.__seed || null;
  const config = presets();
  const bg = config.background;
  const unblurred = clearBlurredBackgrounds(doc, context);
  const repaired = unblurred.replaced + unblurred.removed + unblurred.canvases;
  let scenes = op.selector
    ? selectSegments(doc, op.selector).map(e => ({ id: e.segment.id, trackIndex: e.trackIndex, range: e.segment.target_timerange }))
    : findCircleScenes(doc);
  let skipped = 0;
  const preserved = op.includeTemplate ? null : preservedRange(context.projectDir);
  if (preserved && !op.selector) {
    const before = scenes.length;
    scenes = scenes.filter(s => s.range.start < preserved.start);
    skipped = before - scenes.length;
  }
  if (!scenes.length) {
    return {
      changed: repaired, scenes: 0, skippedTemplate: skipped, unblurred,
      ...(unblurred.warnings ? { warnings: unblurred.warnings } : {}),
      note: skipped
        ? `no circle scenes outside the cloned preset (${skipped} skipped; use --include-template to override)`
        : 'no circle scenes with a white ring found'
    };
  }

  const byId = new Map(allSegments(doc).map(e => [e.segment.id, e]));
  // Behind everything except the empty main track. Inserting at the circle's own
  // index dropped the blur ON TOP of the B-roll that the circle is sharing the
  // frame with.
  let bgTrack = doc.tracks.find(t => t.type === 'video' && t.name === 'layout-background');
  if (!bgTrack) {
    bgTrack = insertOverlayTrack(doc, 1, mint('track:layout-background'));
    bgTrack.name = 'layout-background';
  }

  let changed = 0, overBlack = 0;
  for (const scene of scenes) {
    const entry = byId.get(scene.id);
    if (!entry) continue;
    const subject = entry.segment;
    // The clear room plate — never a blurred copy of the face (clearBackgroundPlate).
    const plate = clearBackgroundPlate(doc, bg.segmentTemplate, {
      id: mint(`${subject.id}:bgplate`), target: subject.target_timerange,
      renderIndex: Math.max(0, (subject.render_index || 0) - 1), desc: 'layout:background-blur', projectDir: context?.projectDir || null });
    if (!plate) { overBlack++; continue; }
    bgTrack.segments = (bgTrack.segments || []).filter(s =>
      !(s.target_timerange.start === subject.target_timerange.start
        && s.target_timerange.duration === subject.target_timerange.duration));
    bgTrack.segments.push(plate);
    changed++;
  }
  bgTrack.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  // An empty lane we just made for nothing is not left behind.
  if (!bgTrack.segments.length) doc.tracks = doc.tracks.filter(t => t !== bgTrack);
  renumberTracks(doc);
  // Circles and cards with no plate behind them sit over black. Say so; the gate's
  // card-background check is the blocking version.
  const spans = overBlack + unblurred.overBlack;
  const warnings = spans ? [plateWarning(plateStatus(), spans)] : null;
  return { changed: changed + repaired, scenes: scenes.length, skippedTemplate: skipped, unblurred,
    ...(warnings ? { warnings } : {}), track: doc.tracks.includes(bgTrack) ? doc.tracks.indexOf(bgTrack) : null };
}


/** The active-timeline document, which is what CapCut actually plays. */
function activeDoc(projectDir) {
  const state = loadProject(projectDir);
  const group = state.groups.find(g => g.name.startsWith('timeline:')) || state.groups[0];
  return group.doc;
}

const round3 = v => Math.round(v * 1000) / 1000;

/**
 * Transcript caches are keyed by the source file that was transcribed, not necessarily by
 * the path CapCut currently stores. `localize` deliberately changes that path, and rl2 also
 * gives every take the same `screen.mp4` basename, so basename-only lookup is not enough.
 *
 * The sidecar names below are intentionally additive. Older projects have no map, while
 * newer callers may persist one of these small maps beside the draft. Material-level fields
 * are checked first because they survive a project copy without another file being present.
 */
const ORIGINAL_PATH_KEYS = [
  'original_path', 'originalPath', 'original_source', 'originalSource',
  'source_path', 'sourcePath', 'source_file', 'sourceFile', 'origin_path', 'originPath',
  'media_path', 'mediaPath', 'file_path', 'filePath', 'file_Path',
  // A derived file (denoise, blur) has no transcript of its own; its original does.
  'derived_from_path',
];
const TRANSCRIPT_PATH_KEYS = [
  'transcript_path', 'transcriptPath', 'whisper_path', 'whisperPath',
  'transcript_file', 'transcriptFile', 'cache_path', 'cachePath'
];
const SOURCE_MAP_FILES = [
  path.join('.capcutctl', 'media-map.json'),
  path.join('.capcutctl', 'media_map.json'),
  path.join('.capcutctl', 'media-sources.json'),
  path.join('.capcutctl', 'media_sources.json'),
  path.join('.capcutctl', 'source-map.json'),
  path.join('.capcutctl', 'source_map.json'),
  path.join('.capcutctl', 'sources.json'),
  path.join('.capcutctl', 'created.json')
];

function pathValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isPathLike(value) {
  return Boolean(pathValue(value))
    && (value.includes('/') || value.includes('\\') || /\.[a-z0-9]{2,8}$/i.test(value));
}

function absolutePath(value, base) {
  const raw = pathValue(value);
  if (!raw) return null;
  const expanded = expand(raw);
  return path.normalize(path.isAbsolute(expanded) ? expanded : path.resolve(base, expanded));
}

function pushUnique(list, value, base) {
  const resolved = absolutePath(value, base);
  if (resolved && !list.includes(resolved)) list.push(resolved);
}

/** Read known optional maps without making a malformed map break `scenes`. */
function sourceMaps(projectDir) {
  const maps = [];
  for (const relative of SOURCE_MAP_FILES) {
    const file = path.join(projectDir || '.', relative);
    if (!fs.existsSync(file)) continue;
    try { maps.push(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* fall back below */ }
  }
  return maps;
}

/**
 * Extract original paths from both direct `{localized: original}` maps and record-shaped
 * maps such as `{id, localizedPath, originalPath}`. The walk is deliberately conservative:
 * arbitrary strings are not treated as paths unless they are attached to a matching key/id.
 */
function mappedSourcePaths(maps, material, localizedPath, base) {
  const out = [];
  const wanted = new Set([
    pathValue(material?.id), pathValue(localizedPath), path.basename(localizedPath || ''),
    material?.material_name, material?.name
  ].filter(Boolean));
  const idKeys = new Set(['id', 'material_id', 'materialId', 'localized_id', 'localizedId']);
  const localKeys = new Set([
    'localized', 'localized_path', 'localizedPath', 'destination', 'destination_path',
    'destinationPath', 'dest', 'to', 'path', 'local_path', 'localPath'
  ]);
  const originalKeys = new Set(ORIGINAL_PATH_KEYS.concat(['original', 'source', 'from']));

  const visit = (node, keyHint = null) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, keyHint);
      return;
    }
    if (!node || typeof node !== 'object') return;

    const keyMatches = keyHint != null && wanted.has(String(keyHint));
    const idMatches = [...idKeys].some(key => wanted.has(String(node[key] ?? '')));
    const localMatches = [...localKeys].some(key => {
      const value = pathValue(node[key]);
      return value && (value === localizedPath || path.normalize(value) === path.normalize(localizedPath || '')
        || path.basename(value) === path.basename(localizedPath || ''));
    });
    const recordMatches = keyMatches || idMatches || localMatches;

    if (recordMatches) {
      for (const key of originalKeys) {
        const value = node[key];
        if (isPathLike(value)) pushUnique(out, value, base);
        else if (value && typeof value === 'object') {
          for (const nested of ORIGINAL_PATH_KEYS) if (isPathLike(value[nested])) pushUnique(out, value[nested], base);
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      // Direct maps use the localized path/material id as the object key.
      if (wanted.has(key) && isPathLike(value)) pushUnique(out, value, base);
      visit(value, key);
    }
  };

  for (const map of maps) visit(map);
  return out.filter(candidate => path.normalize(candidate) !== path.normalize(localizedPath || ''));
}

function materialSourcePaths(material, mediaPath, projectDir) {
  const base = projectDir || process.cwd();
  const out = [];
  for (const key of ORIGINAL_PATH_KEYS) {
    const value = material?.[key];
    if (isPathLike(value)) pushUnique(out, value, base);
    else if (value && typeof value === 'object') {
      for (const nested of ORIGINAL_PATH_KEYS) if (isPathLike(value[nested])) pushUnique(out, value[nested], base);
    }
  }
  if (mediaPath) pushUnique(out, mediaPath, base);
  return out;
}

function transcriptStems(sourcePaths) {
  const stems = [];
  const add = value => {
    const stem = path.basename(value || '').replace(/\.[^.]+$/, '');
    if (!stem) return;
    for (const candidate of [stem, stem.includes('__') ? stem.split('__').at(-1) : null,
      stem.includes('-') ? stem.split('-')[0] : null]) {
      if (candidate && !stems.includes(candidate)) stems.push(candidate);
    }
  };
  for (const source of sourcePaths) add(source);
  return stems;
}

/**
 * How one whisper cache relates to the media it may describe. Keyed caches
 * (`<stem>.whisper-<slug>.<key>.json`) carry the source token, so two takes both named
 * face.mp4 can share a cache dir: a token is checked against every source on disk, never
 * trusted by name. An unreadable file stays a candidate so the caller can report it.
 */
function whisperVerdict(file, media) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 'legacy'; }
  if (!media.length) return indexVerdict(data, null);
  const verdicts = media.map(source => indexVerdict(data, source));
  if (verdicts.includes('match')) return 'match';
  return verdicts.includes('legacy') ? 'legacy' : 'mismatch';
}

function transcriptFileInDirectory(directory, stems, media = [], ambiguous = []) {
  if (!directory || !fs.existsSync(directory)) return null;
  let names;
  try { names = fs.readdirSync(directory).sort(); } catch { return null; }
  for (const stem of stems) {
    const legacy = [], unverified = [];
    for (const name of names.filter(n => n.startsWith(`${stem}.whisper`))) {
      const file = path.join(directory, name);
      const verdict = whisperVerdict(file, media);
      if (verdict === 'match') return file;
      if (verdict === 'legacy') legacy.push(file);
      else if (verdict === 'unverified') unverified.push(file);
    }
    // Several keyed caches and no media to tell them apart: refuse rather than guess a take.
    if (unverified.length > 1) { ambiguous.push(...unverified); continue; }
    if (unverified.length) return unverified[0];
    if (legacy.length) return legacy[0];
    const old = names.find(name => name === `${stem}_transcript_ar.json`);
    if (old) return path.join(directory, old);
  }
  return null;
}

function transcriptCandidates(mediaPath, projectDir, material) {
  const base = projectDir || process.cwd();
  const sources = materialSourcePaths(material, mediaPath, base);
  const mapped = mappedSourcePaths(sourceMaps(projectDir), material, mediaPath, base);
  for (const source of mapped.reverse()) sources.unshift(source);

  const direct = [];
  for (const key of TRANSCRIPT_PATH_KEYS) {
    const value = material?.[key];
    if (isPathLike(value)) pushUnique(direct, value, base);
  }

  const directories = [];
  const addDirectory = directory => {
    if (!directory) return;
    const resolved = path.normalize(directory);
    if (!directories.includes(resolved)) directories.push(resolved);
  };
  const envCache = process.env.CAPCUTCTL_VIDEO_INDEX || process.env.VIDEO_INDEX_DIR;
  if (envCache) addDirectory(expand(envCache));
  for (const source of sources) {
    const dir = path.dirname(source);
    addDirectory(path.join(dir, '.video-index'));
    addDirectory(path.join(dir, '.cache', 'video-index'));
    addDirectory(dir); // supports a transcript saved beside the source
  }
  addDirectory(path.join(base, '.capcutctl', '.video-index'));
  addDirectory(path.join(base, '.video-index'));
  // Keep the historical cache as the last fallback. It is useful for old projects, but must
  // not be the only place we look after a source has been localized from elsewhere.
  addDirectory(path.join(os.homedir(), 'Downloads', '.video-index'));

  const stems = transcriptStems(sources);
  const media = sources.filter(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  const files = [...direct.filter(file => fs.existsSync(file))];
  const ambiguous = [];
  for (const directory of directories) {
    const file = transcriptFileInDirectory(directory, stems, media, ambiguous);
    if (file && !files.includes(file)) files.push(file);
  }
  return { files, sources, directories, stems, ambiguous };
}

function transcriptPayloadSegments(payload) {
  if (Array.isArray(payload)) return payload;
  return payload?.segments || payload?.transcript?.segments || payload?.result?.segments || [];
}

function normalizeTranscriptSegments(payload) {
  return transcriptPayloadSegments(payload).map(segment => {
    const start = Number(segment?.start);
    const end = Number(segment?.end ?? (Number(segment?.duration) + start));
    const text = String(segment?.text ?? segment?.transcript ?? '').trim();
    return { start, end, text, words: segment?.words || [] };
  }).filter(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end)
    && segment.end >= segment.start && segment.text);
}

/**
 * Resolve a transcript for a CapCut material. The returned status is part of the public
 * read API so callers can distinguish "no words overlap this clip" from "no cache was found".
 */
export function resolveTranscript(mediaPath, projectDir = null, material = null) {
  if (!mediaPath) {
    return {
      status: 'missing', segments: [], source: null, path: null,
      note: 'No transcript cache: the video material has no source path.'
    };
  }
  const lookup = transcriptCandidates(mediaPath, projectDir, material);
  if (!lookup.files.length) {
    const source = lookup.sources[0] || mediaPath;
    const where = lookup.directories.length ? ` Searched: ${lookup.directories.join(', ')}.` : '';
    const unsure = lookup.ambiguous.length
      ? ` Refused ${lookup.ambiguous.length} keyed caches that could belong to another take with the same name (the source is not on disk to check): ${lookup.ambiguous.map(f => path.basename(f)).join(', ')}.`
      : '';
    return {
      status: 'missing', segments: [], source, path: null,
      note: `No transcript cache found for ${path.basename(source)}.${where}${unsure}`
    };
  }
  let invalid = null;
  let empty = null;
  for (const file of lookup.files) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      invalid ||= {
        status: 'invalid', segments: [], source: lookup.sources[0] || mediaPath, path: file,
        note: `Transcript cache ${file} could not be read: ${error.message}`
      };
      continue;
    }
    const segments = normalizeTranscriptSegments(payload);
    if (segments.length) {
      return { status: 'resolved', segments, source: lookup.sources[0] || mediaPath, path: file, note: null };
    }
    empty ||= {
      status: 'empty', segments, source: lookup.sources[0] || mediaPath, path: file,
      note: `Transcript cache ${file} contains no usable segments.`
    };
  }
  return invalid || empty || {
    status: 'missing', segments: [], source: lookup.sources[0] || mediaPath, path: null,
    note: `No usable transcript cache found for ${path.basename(mediaPath)}.`
  };
}

/**
 * The words heard between two source times, or null. A Whisper segment often holds a false start and its
 * retake, so the words decide, not the segment. Whisper starts the first word of a sentence too early:
 * a word is heard where it ends, or where more than half of it lies.
 */
function heard(segments, from, to) {
  const inside = w => (w.end > from && w.end <= to) || Math.min(to, w.end) - Math.max(from, w.start) > (w.end - w.start) / 2;
  return segments.map(({ start, end, text, words }) => (words.length
    ? words.filter(inside).map(w => String(w.word ?? w.text ?? '').trim()).join(' ')
    : start < to && end > from ? text : '')).filter(Boolean).join(' ') || null;
}

/** Human-readable scene list, so you can pick what to restyle without opening CapCut; with what is said in each. */
export function describeScenes(projectDir, trackFilter = null, withTranscript = false) {
  const doc = activeDoc(projectDir);
  const config = presets();
  const mats = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const rows = [];
  for (const { segment, trackIndex, track } of allSegments(doc)) {
    if (track.type !== 'video') continue;
    if (trackFilter != null && trackIndex !== trackFilter) continue;
    const t = segment.target_timerange;
    const sr = segment.source_timerange;
    let style = 'plain';
    for (const name of Object.keys(config.layouts)) if (hasLayoutMask(doc, segment, name)) style = name;
    // overlay plates (seam-bar / white-ring / background-blur) are named by their role
    const role = (segment.desc || '').startsWith('layout:') ? segment.desc.slice(7) : null;
    if (role && !config.layouts[role]) style = role;
    const mat = mats.get(segment.material_id);
    rows.push({
      id: segment.id,
      track: trackIndex,
      start: round3(t.start / 1e6),
      end: round3((t.start + t.duration) / 1e6),
      style,
      scale: segment.clip?.scale?.x,
      transformY: segment.clip?.transform?.y,
      desc: segment.desc || null,
      media: mat?.path ? path.basename(mat.path) : null,
      source: sr ? [round3(sr.start / 1e6), round3((sr.start + sr.duration) / 1e6)] : null
    });
  }
  if (withTranscript) {
    const byMedia = new Map();
    const rowById = new Map();
    for (const row of rows) if (!rowById.has(row.id)) rowById.set(row.id, row);
    for (const { segment, track } of allSegments(doc)) {
      if (track.type !== 'video') continue;
      const mat = mats.get(segment.material_id);
      const row = rowById.get(segment.id);
      if (!row) continue;
      if (mat?.type === 'photo') {
        row.transcriptStatus = 'not-applicable';
        row.transcriptNote = 'Photo/plate material has no spoken transcript.';
        continue;
      }
      const key = `${mat?.id || ''}:${mat?.path || ''}`;
      if (!byMedia.has(key)) byMedia.set(key, resolveTranscript(mat?.path, projectDir, mat));
      const resolved = byMedia.get(key);
      row.says = null;
      row.transcriptStatus = resolved.status;
      row.transcriptNote = resolved.note;
      if (resolved.path) row.transcriptPath = resolved.path;
      if (resolved.source) row.transcriptSource = resolved.source;
      if (resolved.status !== 'resolved' && resolved.note) row.note = resolved.note;
      if (resolved.status === 'missing' || resolved.status === 'invalid') continue;
      const sr = segment.source_timerange || { start: 0, duration: 0 };
      row.says = heard(resolved.segments, sr.start / 1e6, (sr.start + sr.duration) / 1e6);
    }
  }
  return rows.sort((a, b) => a.start - b.start || a.track - b.track);
}

/**
 * Turn `layout <name> --segments|--at` into a normal v1 spec, so layouts ride the
 * same transaction, snapshot, mirror-sync and doctor path as every other edit.
 */
/** A recording of the edit: not a photo, and not a graphic, a plate, a logo or a bar that capcutctl lays over one. */
const isRecording = (segment, media) => !(media?.type && media.type !== 'video') && !media?.capcutctl_mograph
  && (segment.desc === SCREEN_RECORDING_DESC || !isOwnLabel(segment.desc));

/**
 * Resolve --segments / --at into concrete segment ids, refusing to guess. Where several clips lie
 * over each other, `face` says which one is meant: only the talking head becomes a circle or a
 * split, and only a recording beside it is B-roll or a screen.
 */
function resolveIds(projectDir, opts, { required = true, face }) {
  const { doc } = loadWorkingDoc(projectDir);   // with the labels that a save in CapCut takes away
  const ids = [...(opts.segments || [])];
  for (const seconds of opts.at || []) {
    const us = Math.round(seconds * 1e6);
    let hits = allSegments(doc).filter(({ segment, track, trackIndex }) =>
      track.type === 'video'
      && (opts.track == null || trackIndex === opts.track)
      && segment.target_timerange.start <= us
      && us < segment.target_timerange.start + segment.target_timerange.duration);
    if (!hits.length) {
      throw new CapcutError(`No video segment covers ${seconds}s${opts.track == null ? '' : ` on track ${opts.track}`}.`,
        { code: 'SELECTOR_EMPTY', exitCode: 2 });
    }
    if (hits.length > 1 && opts.track == null) {
      const talking = talkingTrack(doc), faces = talking ? faceClips(doc, talking) : new Set();
      const media = new Map((doc.materials.videos || []).map(m => [m.id, m]));
      const recordings = hits.filter(({ segment: s }) => !faces.has(s) && isRecording(s, media.get(s.material_id)));
      const meant = face ? hits.filter(h => faces.has(h.segment)) : recordings;
      // One that is called a face, but is not on the track of the talking head: name or track is wrong, so somebody has to say it.
      if (meant.length !== 1 || recordings.some(({ segment: s }) => isNamedFace(s, media))) {
        throw new CapcutError(
          `${hits.length} segments cover ${seconds}s: ${hits.map(h => `track ${h.trackIndex} "${h.track.name || h.segment.desc || ''}"`).join(', ')}. Re-run with --track NAME|N.`,
          { code: 'SELECTOR_AMBIGUOUS', exitCode: 2 }
        );
      }
      hits = meant;
    }
    ids.push(hits[0].segment.id);
  }
  if (required && !ids.length) {
    throw new CapcutError('layout requires --segments ID[,ID] or --at SECONDS[,SECONDS].', { exitCode: 2 });
  }
  const known = new Set(allSegments(doc).map(e => e.segment.id));
  for (const id of ids) if (!known.has(id)) throw new CapcutError(`Segment ${id} is not in this project.`, { code: 'SELECTOR_EMPTY', exitCode: 2 });
  return ids;
}

/**
 * Turn `layout <name> --segments|--at` into a normal v1 spec, so layouts ride the
 * same transaction, snapshot, mirror-sync and doctor path as every other edit.
 */
/** The seam runs at 1/3 of the height (y 640): the face under it keeps its chin above y 1500. */
export const SPLIT_LINE = 3;
/** The least scale at which a recording fills the top part of a split: as wide as the canvas, and down to the seam. */
export function splitScale(width, height, [W, H] = [1080, 1920]) {
  return Math.max(W / width, H / SPLIT_LINE / height) / Math.min(W / width, H / height);
}
/**
 * Place a B-roll clip in the TOP part of a split screen, framed on a chosen source row.
 *
 *   displayed height = 1920 * s / fitK ... in canvas terms the clip is (sw,sh) fitted then
 *   scaled, so a source row R lands at canvas y = clipTop + R*k0*s. Solving for the row to
 *   sit at the centre of the top part (y=320) gives the transform; the mask line that cuts
 *   the clip at the seam (y=640) then falls out in half-clip units.
 *
 * The window is clamped inside the frame: a window running off the top or bottom leaves
 * blank canvas behind the B-roll, which is the one thing the look must never have.
 */
export function brollFocus({ sourceWidth, sourceHeight, row, scale, canvas = [1080, 1920] }) {
  const [W, H] = canvas.map(Number);
  const sw = Number(sourceWidth), sh = Number(sourceHeight), requestedRow = Number(row);
  if (!(W > 0 && H > 0 && sw > 0 && sh > 0)) {
    throw new CapcutError('layout.broll: source and canvas dimensions must be positive.', { code: 'BAD_DIMENSIONS', exitCode: 2 });
  }
  if (!Number.isFinite(requestedRow)) {
    throw new CapcutError('layout.broll: --row must be a finite source-pixel row.', { code: 'BAD_ROW', exitCode: 2 });
  }
  const half = H / SPLIT_LINE;                            // the B-roll's part of the canvas, above the seam
  const k0 = Math.min(W / sw, H / sh);
  const fillScale = (W / sw) / k0;                       // scale at which the clip is exactly canvas-wide
  const heightScale = half / (sh * k0);                 // scale at which it is exactly that tall
  const minScale = splitScale(sw, sh, [W, H]);
  let s = scale == null ? fillScale : Number(scale);
  if (!(s > 0) || !Number.isFinite(s)) {
    throw new CapcutError('layout.broll: --scale must be a finite positive number.', { code: 'BAD_SCALE', exitCode: 2 });
  }
  // A landscape capture fitted to the canvas width is shorter than the upper part of a split.
  // Automatically inventing a crop here is what made `layout broll` silently produce a short
  // floating rectangle, so auto scale refuses and names the scale that fills the half.
  if (scale == null && sh * k0 * s < half - 1e-6) {
    throw new CapcutError(
      `layout broll: a ${sw}x${sh} capture at fill width is ${(sh * k0 * s).toFixed(0)}px tall, short of the `
      + `${half.toFixed(0)}px upper part. A landscape capture: pass --row R --scale ${minScale.toFixed(5)} `
      + '(or larger) to crop it natively. A portrait window capture: use layout screen.',
      { code: 'BROLL_NEEDS_SCREEN_LAYOUT', exitCode: 2, details: { minScale } }
    );
  }
  // A hand-typed minimum is usually a rounding hair under the exact one; snap it up rather
  // than refuse, and only complain when the clip would genuinely show background. An explicit
  // scale gets the same blank-band guard as auto: the canvas width first, then the half's height.
  let snapped = false;
  if (s < fillScale) {
    if (s > fillScale * 0.99) { s = fillScale; snapped = true; }
    else {
      throw new CapcutError(
        `scale ${s.toFixed(5)} leaves the clip ${(sw * k0 * s).toFixed(0)}px wide on a ${W}px canvas — `
        + `that is blank background either side. Minimum is ${minScale.toFixed(5)}.`,
        { code: 'BROLL_TOO_SMALL', exitCode: 2, details: { minScale } });
    }
  }
  if (s < heightScale) {
    if (s > heightScale * 0.99) { s = heightScale; snapped = true; }
    else {
      throw new CapcutError(
        `scale ${s.toFixed(5)} shows the clip ${(sh * k0 * s).toFixed(0)}px tall in the ${half.toFixed(0)}px `
        + `upper part — that is a blank band under it. Minimum is ${minScale.toFixed(5)}.`,
        { code: 'BROLL_TOO_SHORT', exitCode: 2, details: { minScale } });
    }
  }
  const visibleRows = Math.min(sh, half / (k0 * s));
  const clamped = Math.max(visibleRows / 2, Math.min(sh - visibleRows / 2, requestedRow));
  // Half the clip's ON-CANVAS height. This used to be written `(H / 2) * s`, which is the same
  // number ONLY while k0 === H / sh — i.e. only for sources taller than the canvas aspect, which
  // is every phone capture this was built on. A source that is WIDER than the canvas aspect takes
  // k0 = W / sw, and the shorthand then placed the clip dead-centre (ty = 0) instead of in the top
  // half: a 1080x960 B-roll rendered with 480px of black above it and its bottom 480px buried
  // under the talking head. `doctor` cannot see that; only a composited frame shows it.
  const halfDisplayedHeight = (sh / 2) * k0 * s;
  const ty = (H / 2 - half / 2 - halfDisplayedHeight + clamped * k0 * s) / (H / 2);
  // Seam offset in half-CLIP units (y up), carrying the same generalisation.
  const maskCenterY = (H / 2 - half - ty * (H / 2)) / halfDisplayedHeight;
  return {
    clip: { scale: { x: s, y: s }, transform: { x: 0, y: round6(ty) }, rotation: 0,
            flip: { horizontal: false, vertical: false }, alpha: 1 },
    mask: { width: 0.28, height: 0, centerX: 0, centerY: round6(maskCenterY), rotation: 0,
            feather: 0, expansion: 0, roundCorner: 0, invert: false, aspectRatio: 1 },
    scale: s, snapped, row: clamped, clamped: Math.abs(clamped - requestedRow) > 0.5,
    window: [Math.max(0, Math.round(clamped - visibleRows / 2)), Math.min(sh, Math.round(clamped + visibleRows / 2))],
  };
}
const round6 = v => Math.round(v * 1e6) / 1e6;

/** Frame an existing B-roll segment on a source row, and cut it at the seam. */
export function opLayoutBroll(doc, op) {
  SEED = op.__seed || null;
  const found = selectSegments(doc, op.selector || {});
  if (!found.length) throw new CapcutError(`layout.broll: no segment matched ${JSON.stringify(op.selector)}.`, { code: 'SELECTOR_EMPTY' });
  const targets = op.all ? found : found.slice(0, 1);
  // Only a scale changes the framing. `crop`/`frame`/`framing: true` used to switch the
  // blank-band guard off without framing anything, so a 1920x1080 capture kept its band.
  const explicitScale = op.scale ?? op.framing?.scale;
  // Compute every frame before mutating any segment. A multi-selection that contains one
  // landscape capture must fail as a whole, not leave the earlier targets half-applied.
  const plans = targets.map(entry => {
    const seg = entry.segment;
    const mat = (doc.materials?.videos || []).find(m => m.id === seg.material_id);
    if (!mat?.width || !mat?.height) throw new CapcutError(`layout.broll: material for ${seg.id} has no dimensions.`, { code: 'MISSING_MATERIAL_SOURCE' });
    const cc = doc.canvas_config || {};
    const g = brollFocus({ sourceWidth: mat.width, sourceHeight: mat.height,
                           row: op.row, scale: explicitScale,
                           canvas: [cc.width || 1080, cc.height || 1920] });
    return { entry, seg, mat, g };
  });
  const out = [];
  for (const { seg, g } of plans) {
    seg.clip = clone(g.clip);
    seg.uniform_scale = { on: true, value: 1.0 };
    if (op.seam === false) { seg.enable_video_mask = false; }
    else applyMask(doc, seg, presets().layouts['split-screen'].subject.maskTemplate, g.mask);
    out.push({ id: seg.id, scale: g.scale, row: g.row, window: g.window, clamped: g.clamped, snapped: g.snapped });
  }
  return { changed: out.length, framed: out };
}

export const SCREEN_LAYOUT_OPERATION = 'layout.screen';
const SCREEN_LAYOUT_ROLES = new Set([
  'layout:screen-frame', 'layout:screen-pip', 'layout:screen-pip-ring', 'layout:screen-blur'
]);
const SCREEN_RECORDING_DESC = 'layout:screen-recording';
const SCREEN_HELPER_TRACK_RE = /^layout-screen-(background|frame|pip|pip-ring)(?:--[A-Za-z0-9._-]+)?$/;
const SCREEN_HIDDEN = 'screen_layout_hidden';
const SCREEN_PARENT = 'screen_layout_parent_id';
const SCREEN_ORIGINAL_ALPHA = 'screen_layout_original_alpha';
const SCREEN_ORIGINAL_KEYFRAMES = 'screen_layout_original_common_keyframes';
const SCREEN_ORIGINAL_KEYFRAME_REFS = 'screen_layout_original_keyframe_refs';

function screenLayerOwner(segment) {
  return segment?.screen_recording_id || segment?.screenRecordingId || segment?.layout_owner_id || null;
}

function screenRoleFromTrack(track) {
  return String(track?.name || '').match(SCREEN_HELPER_TRACK_RE)?.[1] || null;
}

function isScreenHelperTrack(track) {
  return track?.type === 'video' && track?.flag === 2 && screenRoleFromTrack(track) != null;
}

/** Recognise an existing RL2/window capture without trusting an arbitrary video selector. */
export function isScreenRecordingSegment(doc, value) {
  const segment = value?.segment || value;
  if (!segment || typeof segment !== 'object') return false;
  const material = (doc.materials?.videos || []).find(item => item.id === segment.material_id);
  const desc = String(segment.desc || '').trim().toLowerCase();
  if (desc === SCREEN_RECORDING_DESC || segment.screen_recording === true || segment.screenRecording === true
      || segment.layout_role === 'screen-recording' || segment.layoutRole === 'screen-recording') return true;
  if (/screen[ _-]*(recording|capture)/i.test(desc) || /raw[ _-]*(window|screen)[ _-]*capture/i.test(desc)) return true;
  // A filename and dimensions are not an identity: an ordinary 720x1050 clip can have
  // `screen.mp4` as its name. Callers must carry an explicit screen marker instead of making
  // an arbitrary video selector eligible for this layout.
  return Boolean(segment.source_take_id && material?.source_take_id
    && segment.source_take_id === material.source_take_id
    && (segment.screen_recording_id || segment.screenRecordingId));
}

function assertScreenRecordingEntry(doc, entry) {
  if (entry.track?.type !== 'video') {
    throw new CapcutError(`layout.screen: selected segment ${entry.segment?.id || '<unknown>'} is not video footage.`,
      { code: 'NOT_SCREEN_RECORDING', exitCode: 2 });
  }
  if (entry.track.flag === 0) {
    throw new CapcutError('layout.screen: the main/cover track stays empty; select an overlay recording.',
      { code: 'MAIN_TRACK', exitCode: 2 });
  }
  if (!isScreenRecordingSegment(doc, entry)) {
    throw new CapcutError(
      `layout.screen: selector matched ${entry.segment?.id || '<unknown>'}, but it is not an existing screen recording. `
      + 'Select a layout:screen-recording segment or pass media/at/duration to create one.',
      { code: 'NOT_SCREEN_RECORDING', exitCode: 2 });
  }
}

function selectorValue(value) {
  if (typeof value === 'string' || typeof value === 'number') return { id: String(value) };
  if (!value || typeof value !== 'object') return null;
  const selector = clone(value);
  if (selector.trackIndex != null) selector.trackIndex = Number(selector.trackIndex);
  return selector;
}

function sameRange(a, b) {
  return a?.start === b?.start && a?.duration === b?.duration;
}

function rangesOverlap(a, b) {
  return Boolean(a && b && a.start < b.start + b.duration && b.start < a.start + a.duration);
}

function rangeIntersection(a, b) {
  if (!rangesOverlap(a, b)) return null;
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.start + a.duration, b.start + b.duration);
  return end > start ? { start, duration: end - start } : null;
}

function sliceSegment(segment, targetRange, id) {
  const oldTarget = segment.target_timerange;
  const piece = clone(segment);
  piece.id = id;
  piece.target_timerange = clone(targetRange);
  if (segment.source_timerange && oldTarget?.duration > 0) {
    const speed = segment.source_timerange.duration / oldTarget.duration;
    const offset = targetRange.start - oldTarget.start;
    piece.source_timerange = {
      start: segment.source_timerange.start + Math.round(offset * speed),
      duration: Math.round(targetRange.duration * speed)
    };
  }
  if (piece.render_timerange) {
    piece.render_timerange = {
      ...piece.render_timerange,
      start: targetRange.start,
      duration: targetRange.duration
    };
  }
  return piece;
}

function restoreScreenHiddenPrincipal(subject) {
  if (!subject) return;
  const hasAlphaBackup = Object.prototype.hasOwnProperty.call(subject, SCREEN_ORIGINAL_ALPHA);
  const hasKeyframeBackup = Object.prototype.hasOwnProperty.call(subject, SCREEN_ORIGINAL_KEYFRAMES);
  const alphaGroups = (subject.common_keyframes || []).filter(group => group.property_type === 'KFTypeAlpha');
  const strippedHiddenAlpha = Number(subject.clip?.alpha) === 0
    && alphaGroups.length > 0
    && alphaGroups.every(group => (group.keyframe_list || []).length > 0
      && group.keyframe_list.every(keyframe => Array.isArray(keyframe.values)
        && keyframe.values.length > 0 && keyframe.values.every(value => Number(value) === 0)));
  if (subject[SCREEN_HIDDEN] || hasAlphaBackup || hasKeyframeBackup || strippedHiddenAlpha) {
    subject.clip ||= {};
    subject.clip.alpha = hasAlphaBackup && Number.isFinite(Number(subject[SCREEN_ORIGINAL_ALPHA]))
      ? Number(subject[SCREEN_ORIGINAL_ALPHA]) : 1;
    if (hasKeyframeBackup) subject.common_keyframes = clone(subject[SCREEN_ORIGINAL_KEYFRAMES]);
    if (Object.prototype.hasOwnProperty.call(subject, SCREEN_ORIGINAL_KEYFRAME_REFS)) {
      subject.keyframe_refs = clone(subject[SCREEN_ORIGINAL_KEYFRAME_REFS]);
    }
    if (strippedHiddenAlpha && !hasKeyframeBackup) {
      subject.common_keyframes = (subject.common_keyframes || [])
        .filter(group => group.property_type !== 'KFTypeAlpha');
    }
  }
  delete subject[SCREEN_HIDDEN];
  delete subject[SCREEN_PARENT];
  delete subject[SCREEN_ORIGINAL_ALPHA];
  delete subject[SCREEN_ORIGINAL_KEYFRAMES];
  delete subject[SCREEN_ORIGINAL_KEYFRAME_REFS];
}

function hidePrincipalVisual(doc, span) {
  let principal;
  try { principal = principalTrack(doc); } catch { return 0; }
  const source = principal.track;
  const next = [];
  let changed = 0;
  for (const segment of source.segments || []) {
    const target = segment.target_timerange;
    const covered = rangeIntersection(target, span);
    if (!covered || segment[SCREEN_HIDDEN]) {
      next.push(segment);
      continue;
    }
    const start = target.start;
    const end = target.start + target.duration;
    const coveredEnd = covered.start + covered.duration;
    const parentId = segment[SCREEN_PARENT] || segment.id;
    const transitions = new Set((doc.materials?.transitions || []).map(material => material.id));
    const refs = segment.extra_material_refs || [];
    const ownRefs = refs.filter(id => !transitions.has(id));
    const transitionRefs = refs.filter(id => transitions.has(id));
    const pieces = [];
    if (start < covered.start) pieces.push({ range: { start, duration: covered.start - start }, hidden: false });
    pieces.push({ range: covered, hidden: true });
    if (coveredEnd < end) pieces.push({ range: { start: coveredEnd, duration: end - coveredEnd }, hidden: false });
    for (const [index, pieceSpec] of pieces.entries()) {
      const id = index === 0 ? segment.id
        : mint(`screen:hidden:${parentId}:${pieceSpec.range.start}:${pieceSpec.range.duration}`);
      const piece = sliceSegment(segment, pieceSpec.range, id);
      // The first piece keeps the original id and its refs; later pieces get private copies.
      // A shared speed material made one piece's speed edit the other's (and
      // CONFLICTING_MATERIAL_ID), and a shared mask was deleted under a sibling when one piece
      // switched layout. The transition sits at the clip's end, so only the last piece has it.
      const last = index === pieces.length - 1;
      piece.extra_material_refs = [
        ...(index === 0 ? ownRefs : cloneExtrasFor(doc, segment, id, ownRefs)),
        ...(last ? transitionRefs : []),
      ];
      piece[SCREEN_PARENT] = parentId;
      if (pieceSpec.hidden) {
        piece.clip ||= {};
        piece[SCREEN_ORIGINAL_ALPHA] = Number.isFinite(Number(piece.clip.alpha)) ? Number(piece.clip.alpha) : 1;
        piece[SCREEN_ORIGINAL_KEYFRAMES] = clone(piece.common_keyframes || []);
        piece[SCREEN_ORIGINAL_KEYFRAME_REFS] = clone(piece.keyframe_refs || []);
        piece.clip.alpha = 0;
        piece.common_keyframes = (piece.common_keyframes || []).map(group => {
          if (group.property_type !== 'KFTypeAlpha') return group;
          return {
            ...group,
            keyframe_list: (group.keyframe_list || []).map(keyframe => ({
              ...keyframe,
              values: Array.isArray(keyframe.values) ? [0, ...keyframe.values.slice(1)] : [0]
            }))
          };
        });
        piece[SCREEN_HIDDEN] = true;
        changed++;
      }
      next.push(piece);
    }
  }
  source.segments = next;
  renumberTracks(doc);
  return changed;
}

function removeScreenLayersAt(doc, span, recordingId) {
  const removed = [];
  const competing = new Set(allSegments(doc)
    .filter(({ segment }) => isScreenRecordingSegment(doc, segment)
      && segment.id !== recordingId && sameRange(segment.target_timerange, span))
    .map(({ segment }) => segment.id));
  // Old screen layers predate the owner marker. They are safe to clean only when there is no
  // same-range second recording; with two targets, leaving an unowned legacy layer is safer
  // than deleting the other recording's treatment.
  const removeLegacy = competing.size === 0;
  for (const track of doc.tracks || []) {
    if (track.type !== 'video') continue;
    const keep = [];
    for (const segment of track.segments || []) {
      const owner = screenLayerOwner(segment);
      const ownedByTarget = owner != null && String(owner) === String(recordingId);
      const legacyForTarget = owner == null && removeLegacy && sameRange(segment.target_timerange, span);
      if (SCREEN_LAYOUT_ROLES.has(segment.desc) && (ownedByTarget || legacyForTarget)) removed.push(segment);
      else keep.push(segment);
    }
    track.segments = keep;
  }

  // Pip masks and the pip's private extras (speed, canvas …) are generated by this operation.
  // Remove only the records that no remaining segment references; shared native materials stay.
  removeUnreferencedMaterials(doc, new Set(removed.flatMap(segment => segment.extra_material_refs || [])));
  return removed;
}

/**
 * The operations that take placed shots out again: the clip with what a ramp or a split cut off it, the
 * card around it, and the full face back where the card hid it. All is found by its time, because a save
 * in CapCut drops the marks of the owner. `ids` are the clips to take out, `known` those of every shot.
 */
export function removeShotOps(doc, ids, known = ids) {
  const ops = [], end = segment => segment.target_timerange.start + segment.target_timerange.duration;
  for (const { segment: clip, track } of allSegments(doc).filter(({ segment }) => ids.includes(segment.id))) {
    const pieces = [clip], start = clip.target_timerange.start;
    for (const next of track.segments || []) {
      if (next.material_id === clip.material_id && !known.includes(next.id) && Math.abs(next.target_timerange.start - end(pieces.at(-1))) < 2) pieces.push(next);
    }
    const inside = segment => segment.target_timerange.start >= start - 1 && end(segment) <= end(pieces.at(-1)) + 1;
    const plates = allSegments(doc).map(({ segment }) => segment).filter(segment => SCREEN_LAYOUT_ROLES.has(segment.desc) && inside(segment));
    const face = principalTrack(doc).track.segments.filter(segment => (segment[SCREEN_HIDDEN] || segment.clip?.alpha === 0) && inside(segment));
    ops.push(...[...pieces, ...plates].map(({ id }) => ({ op: 'segment.remove', selector: { id } })),
      ...face.map(({ id }) => ({ op: 'layout.apply', layout: 'full-face', selector: { id } })));
  }
  return ops;
}

function screenLaneMoveIndexes(doc, moving, anchor, before) {
  const tracks = doc.tracks.filter(track => track !== moving);
  const anchorIndex = tracks.indexOf(anchor);
  const at = Math.max(1, Math.min(tracks.length, anchorIndex + (before ? 0 : 1)));
  tracks.splice(at, 0, moving);
  return { tracks, indexes: new Map(tracks.map((track, index) => [track, index])), at };
}

function screenLaneCompatible(doc, track, expectedDesc, recordingTrack, span, ownerId, before) {
  if (!isScreenHelperTrack(track) || track === recordingTrack) return false;
  const segments = track.segments || [];
  if (segments.some(segment => segment.desc !== expectedDesc)) return false;
  if (span && segments.some(segment => rangesOverlap(segment.target_timerange, span)
      && String(screenLayerOwner(segment) || '') !== String(ownerId || ''))) return false;

  const moved = screenLaneMoveIndexes(doc, track, recordingTrack, before);
  if (!moved.indexes.has(recordingTrack) || moved.indexes.get(recordingTrack) < 1) return false;
  const recordings = new Map(allSegments(doc)
    .filter(({ segment }) => isScreenRecordingSegment(doc, segment))
    .map(({ segment, track: sourceTrack }) => [String(segment.id), sourceTrack]));
  const laneIndex = moved.indexes.get(track);
  for (const segment of segments) {
    const owner = screenLayerOwner(segment);
    const sourceTrack = owner == null ? null : recordings.get(String(owner));
    if (!sourceTrack) continue;
    const sourceIndex = moved.indexes.get(sourceTrack);
    if (sourceIndex == null) continue;
    const wantsBefore = expectedDesc === 'layout:screen-blur';
    if (wantsBefore ? laneIndex >= sourceIndex : laneIndex <= sourceIndex) return false;
  }
  return true;
}

function validateNamedScreenLane(track, name, recordingTrack, expectedDesc) {
  if (track.type !== 'video') {
    throw new CapcutError(`layout.screen: generated lane "${name}" is not a video track.`,
      { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
  }
  if (track.flag === 0) {
    throw new CapcutError(`layout.screen: generated lane "${name}" is the main/cover track.`,
      { code: 'MAIN_TRACK', exitCode: 2 });
  }
  if (track.flag !== 2) {
    throw new CapcutError(`layout.screen: generated lane "${name}" is not an overlay track (flag=${track.flag}).`,
      { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
  }
  if (track === recordingTrack) {
    throw new CapcutError(`layout.screen: generated lane "${name}" aliases the recording track.`,
      { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
  }
  if ((track.segments || []).some(segment => segment.desc !== expectedDesc)) {
    throw new CapcutError(`layout.screen: generated lane "${track.name}" contains foreign footage.`,
      { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
  }
}

/** Find or create a dedicated screen-layout lane and repair its z-order before reuse. */
function screenTrack(doc, name, recordingTrack, before = false, span = null, ownerId = null) {
  const role = String(name).match(/^layout-screen-(background|frame|pip|pip-ring)$/)?.[1] || null;
  const expectedDesc = role ? `layout:screen-${role === 'background' ? 'blur' : role}` : null;
  const safeName = ownerId ? `${name}--${safeArtifactName(ownerId)}` : name;
  const exact = (doc.tracks || []).find(track => track.name === name);
  if (exact) {
    const sameRangeForeign = span && (exact.segments || []).some(segment => expectedDesc
      && segment.desc === expectedDesc && sameRange(segment.target_timerange, span)
      && String(screenLayerOwner(segment) || '') !== String(ownerId || ''));
    if (!sameRangeForeign) validateNamedScreenLane(exact, name, recordingTrack, expectedDesc);
  }

  const candidates = (doc.tracks || []).filter(track => {
    if (!expectedDesc || !screenRoleFromTrack(track) || screenRoleFromTrack(track) !== role) return false;
    if (track === exact && exact && span && (exact.segments || []).some(segment => expectedDesc
        && sameRange(segment.target_timerange, span)
        && String(screenLayerOwner(segment) || '') !== String(ownerId || ''))) return false;
    if (track !== exact && (track.segments || []).some(segment => segment.desc !== expectedDesc)) return false;
    return screenLaneCompatible(doc, track, expectedDesc, recordingTrack, span, ownerId, before);
  });
  const named = candidates.find(track => track === exact)
    || candidates.find(track => track.name === safeName)
    || candidates[0];
  if (named) {
    const current = doc.tracks.indexOf(named);
    const moved = screenLaneMoveIndexes(doc, named, recordingTrack, before);
    if (!moved.indexes.has(recordingTrack) || moved.indexes.get(recordingTrack) < 1) {
      throw new CapcutError('layout.screen: recording/lane order is invalid.', { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
    }
    doc.tracks.splice(current, 1);
    doc.tracks.splice(moved.at, 0, named);
    renumberTracks(doc);
    return { track: named, index: doc.tracks.indexOf(named), created: false, repaired: current !== moved.at };
  }

  if (recordingTrack.flag === 0 || doc.tracks.indexOf(recordingTrack) < 1) {
    throw new CapcutError('layout.screen: the recording must be on an overlay track; the main/cover track stays empty.',
      { code: 'MAIN_TRACK', exitCode: 2 });
  }
  const createName = exact ? safeName : name;
  if ((doc.tracks || []).some(track => track.name === createName && track !== exact)) {
    throw new CapcutError(`layout.screen: generated lane "${createName}" cannot be reused safely.`,
      { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
  }
  const recordingIndex = doc.tracks.indexOf(recordingTrack);
  const at = Math.max(1, recordingIndex + (before ? 0 : 1));
  const track = insertOverlayTrack(doc, at, mint(`screen:track:${createName}`));
  track.name = createName;
  return { track, index: doc.tracks.indexOf(track), created: true, repaired: false };
}

function pruneEmptyScreenHelperTracks(doc) {
  const before = doc.tracks.length;
  doc.tracks = doc.tracks.filter(track => !(isScreenHelperTrack(track) && !(track.segments || []).length));
  if (doc.tracks.length !== before) renumberTracks(doc);
  return before - doc.tracks.length;
}

function screenPipSelector(op) {
  return selectorValue(op.pipSelector || op.pipSegmentId);
}

function resolveScreenPip(doc, recording, op) {
  const selector = screenPipSelector(op);
  let sourceTrack;
  if (selector) {
    const found = selectSegments(doc, selector).filter(entry => entry.segment.id !== recording.id);
    if (!found.length) {
      throw new CapcutError(`layout.screen: no circle-pip source matched ${JSON.stringify(selector)}.`,
        { code: 'PIP_SELECTOR_EMPTY', exitCode: 2 });
    }
    if (found.length > 1 && op.allPips !== true) {
      throw new CapcutError(`layout.screen: pip selector matched ${found.length} segments; use a unique id or "allPips": true.`,
        { code: 'PIP_SELECTOR_AMBIGUOUS', exitCode: 2 });
    }
    sourceTrack = found[0].track;
  } else {
    let principal;
    try {
      principal = principalTrack(doc, op.pipTrack == null ? null : Number(op.pipTrack));
    } catch (error) {
      throw new CapcutError(
        `layout.screen: provide pipSelector for the talking-head source (${error.message})`,
        { code: 'PIP_SELECTOR_REQUIRED', exitCode: 2 }
      );
    }
    sourceTrack = principal.track;
  }

  const candidates = (sourceTrack.segments || [])
    .filter(segment => segment.id !== recording.id && !SCREEN_LAYOUT_ROLES.has(segment.desc)
      && rangesOverlap(segment.target_timerange, recording.target_timerange))
    .map(segment => ({ segment, track: sourceTrack, trackIndex: doc.tracks.indexOf(sourceTrack) }))
    .sort((a, b) => a.segment.target_timerange.start - b.segment.target_timerange.start);
  if (!candidates.length) {
    throw new CapcutError(
      'layout.screen: no talking-head segment overlaps the recording; pass pipSelector explicitly.',
      { code: 'PIP_SELECTOR_REQUIRED', exitCode: 2 }
    );
  }
  return candidates;
}

function screenTime(value, field, { allowZero = false } = {}) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || (allowZero ? seconds < 0 : seconds <= 0)) {
    throw new CapcutError(`layout.screen: ${field} must be ${allowZero ? 'finite and non-negative' : 'finite and positive'} seconds.`,
      { code: 'BAD_TIME', exitCode: 2 });
  }
  return Math.round(seconds * 1e6);
}

function screenMaterialDuration(value) {
  if (value == null) return null;
  const duration = Number(value);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new CapcutError('layout.screen: mediaDuration must be finite and positive.', { code: 'BAD_TIME', exitCode: 2 });
  }
  // The CLI probe supplies CapCut-native microseconds. Accept seconds as well for direct API
  // callers, while keeping the operation's target/source fields unambiguously in seconds.
  return Math.round(duration > 100_000 ? duration : duration * 1e6);
}

function screenSegmentTemplate(doc) {
  const segments = (doc.tracks || []).filter(track => track.type === 'video')
    .flatMap(track => track.segments || []);
  if (segments.length) {
    const materialKinds = new Map();
    for (const [kind, values] of Object.entries(doc.materials || {})) {
      if (Array.isArray(values)) for (const material of values) if (material?.id) materialKinds.set(material.id, kind);
    }
    const clean = segment => !(segment.extra_material_refs || [])
      .some(ref => ['common_mask', 'video_effects', 'material_animations', 'filters', 'adjusts', 'effects', 'chromas', 'hsl']
        .includes(materialKinds.get(ref)));
    return segments.find(segment => clean(segment) && segment.enable_video_mask === false)
      || segments.find(clean) || segments[0];
  }
  // A blank project still has a track shell, but no segment to clone. Keep the fallback to the
  // native fields that validateDocument needs; CapCut fills the remaining optional fields in.
  return {
    extra_material_refs: [], enable_video_mask: false, speed: 1, volume: 1,
    render_index: 2, keyframe_refs: [], common_keyframes: [],
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0,
      flip: { horizontal: false, vertical: false }, alpha: 1 }
  };
}

function screenTrackForRecording(doc, trackSpec) {
  const requested = trackSpec == null || trackSpec === '' ? 'screen' : trackSpec;
  const numeric = typeof requested === 'number' || /^\d+$/.test(String(requested));
  if (numeric) {
    const index = Number(requested);
    const track = doc.tracks?.[index];
    if (!track || track.type !== 'video') {
      throw new CapcutError(`layout.screen: no video track at index ${index}.`, { code: 'TRACK_MISSING', exitCode: 2 });
    }
    if (track.flag === 0) {
      throw new CapcutError('layout.screen: the main/cover track stays empty; use an overlay track.',
        { code: 'MAIN_TRACK', exitCode: 2 });
    }
    return { track, index, created: false };
  }
  const name = String(requested);
  const existing = (doc.tracks || []).find(track => track.type === 'video' && track.name === name);
  if (existing) {
    const index = doc.tracks.indexOf(existing);
    if (existing.flag === 0) {
      throw new CapcutError('layout.screen: the main/cover track stays empty; use an overlay track.',
        { code: 'MAIN_TRACK', exitCode: 2 });
    }
    if (existing.flag !== 2 || index < 1) {
      throw new CapcutError(`layout.screen: recording lane "${name}" is not a safe overlay track (flag=${existing.flag}).`,
        { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
    }
    if ((existing.segments || []).some(segment => segment.desc !== SCREEN_RECORDING_DESC)) {
      throw new CapcutError(`layout.screen: recording lane "${name}" contains foreign footage.`,
        { code: 'UNSAFE_SCREEN_LANE', exitCode: 2 });
    }
    let principal;
    try { principal = principalTrack(doc).index; } catch { principal = doc.tracks.length; }
    if (index >= principal) {
      doc.tracks.splice(index, 1);
      const at = Math.max(1, Math.min(doc.tracks.length, principal));
      doc.tracks.splice(at, 0, existing);
      renumberTracks(doc);
    }
    return { track: existing, index: doc.tracks.indexOf(existing), created: false };
  }
  let at = 1;
  try { at = principalTrack(doc).index; }
  catch {
    at = (doc.tracks || []).findIndex(track => track.type === 'video' && track.flag === 2);
    if (at < 1) at = 1;
  }
  const track = insertOverlayTrack(doc, at, mint(`screen:recording-track:${name}`));
  track.name = name;
  return { track, index: at, created: true };
}

function ensureScreenMaterial(doc, op, context, screen, sourceStartUs, sourceDurationUs, origin = null) {
  // The origin contract's verdict (assertOrigin in opLayoutScreen) travels with the material and
  // its provenance record, exactly as clip.add's annotateMediaSource writes it.
  const record = (material, source, destination) => {
    stampOrigin(material, origin);
    if (path.resolve(destination) !== source || origin?.kind === 'derived') {
      if (path.resolve(destination) !== source) material.original_path = source;
      recordMediaProvenance(context, {
        materialId: material.id,
        originalPath: source,
        localizedPath: destination,
        sourceTakeId: material.source_take_id,
        origin: origin?.kind || null,
        derivedFromPath: origin?.derivedFrom || null,
        derivedFromOffset: origin?.derivedOffset ?? null,
      });
    }
  };
  // Keep the absolute spelling supplied by the caller on the material for transcript/cache
  // diagnostics. Canonicalization is still used by sourceTakeId and the map writer, so symlink
  // aliases cannot create two identities for one take.
  const source = path.resolve(expand(op.media));
  let destination = source;
  if (op.localize !== false && context.projectDir) {
    destination = localizeMedia(context.projectDir, source, undefined, { dryRun: context.dryRun });
  } else if (!context.dryRun && !fs.existsSync(destination)) {
    throw new CapcutError(`layout.screen: media does not exist: ${source}`, { code: 'MISSING_SOURCE', exitCode: 2 });
  }

  let material = (doc.materials?.videos || []).find(item => {
    if (!item?.path) return false;
    const itemPath = canonicalMediaPath(item.path);
    return itemPath === canonicalMediaPath(destination) || itemPath === canonicalMediaPath(source);
  });
  const width = op.width == null ? Number(screen.source.width) : Number(op.width);
  const height = op.height == null ? Number(screen.source.height) : Number(op.height);
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new CapcutError('layout.screen: media width and height must be finite and positive.',
      { code: 'BAD_DIMENSIONS', exitCode: 2 });
  }
  const probedDuration = screenMaterialDuration(op.mediaDuration);
  const storedDuration = Number(material?.duration);
  const knownDuration = Number.isFinite(storedDuration) && storedDuration > 0 ? storedDuration : probedDuration;
  if (!(knownDuration > 0)) {
    throw new CapcutError('layout.screen: media has no known duration; provide mediaDuration.',
      { code: 'BAD_MEDIA_DURATION', exitCode: 2 });
  }
  if (sourceStartUs + endWithFile(sourceStartUs, sourceDurationUs, knownDuration) > knownDuration + 1) {
    throw new CapcutError(`layout.screen: source window ends at ${(sourceStartUs + sourceDurationUs) / 1e6}s, `
      + `beyond media duration ${knownDuration / 1e6}s.`, { code: 'SOURCE_AFTER_END', exitCode: 2 });
  }
  if (material) {
    if (path.resolve(expand(material.path)) !== path.resolve(destination)) material.path = destination;
    material.source_take_id = sourceTakeId(source);
    material.source_path = source;
    record(material, source, destination);
    if (!material.width) material.width = width;
    if (!material.height) material.height = height;
    material.duration = knownDuration;
    return material;
  }

  const template = (doc.materials?.videos || []).find(item => item.type === 'video')
    || { type: 'video', crop_scale: 1 };
  material = neutralVideoMaterial(template);
  material.id = op.materialId || mint(`screen:material:${path.resolve(destination)}`);
  if ((doc.materials?.videos || []).some(item => item.id === material.id)) {
    throw new CapcutError(`layout.screen: material id ${material.id} already exists.`, { code: 'MATERIAL_ID_CONFLICT', exitCode: 2 });
  }
  material.type = 'video';
  material.path = destination;
  material.material_name = path.basename(destination);
  material.local_material_id = '';
  material.width = width;
  material.height = height;
  material.duration = probedDuration;
  material.source_take_id = sourceTakeId(source);
  material.source_path = source;
  record(material, source, destination);
  ensureMaterialArray(doc, 'videos').push(material);
  return material;
}

function upsertScreenRecording(doc, op, context, screen, origin = null) {
  if (!op.media) throw new CapcutError('layout.screen requires media or an existing recording selector.',
    { code: 'NO_MEDIA', exitCode: 2 });
  assertPortraitWindow(op.width == null ? screen.source.width : op.width,
    op.height == null ? screen.source.height : op.height, 'layout.screen');
  let atUs = screenTime(op.at, '--at', { allowZero: true });
  let durationUs = screenTime(op.duration, '--duration');
  const sourceStartUs = screenTime(op.src == null ? 0 : op.src, '--src', { allowZero: true });
  let sourceDurationUs = screenTime(op.srcDur == null ? op.duration : op.srcDur, '--src-dur');
  const material = ensureScreenMaterial(doc, op, context, screen, sourceStartUs, sourceDurationUs, origin);
  const destination = screenTrackForRecording(doc, op.track);
  const near = (a, b) => Math.abs(a - b) < 5e5 / (doc.fps || 30);
  const existing = (destination.track.segments || []).find(segment =>
    (op.id && segment.id === op.id)
    || (segment.desc === 'layout:screen-recording'
      && segment.material_id === material.id
      && near(segment.target_timerange.start, atUs) && near(segment.target_timerange.duration, durationUs)));
  if (existing) return { segment: existing, track: destination.track, index: doc.tracks.indexOf(destination.track), created: destination.created };
  const room = placeBetween(destination.track.segments, atUs, durationUs, { fps: doc.fps });
  if (room.hit) {
    throw new CapcutError(`layout.screen: recording overlaps ${room.hit.id} on track "${destination.track.name || destination.track.id}".`,
      { code: 'CLIP_OVERLAP', exitCode: 2 });
  }
  sourceDurationUs = Math.round(sourceDurationUs * room.duration / durationUs);
  ({ start: atUs, duration: durationUs } = room);
  const recording = clone(screenSegmentTemplate(doc));
  recording.id = op.id || mint(`screen:recording:${material.id}:${atUs}:${durationUs}:${sourceStartUs}:${sourceDurationUs}`);
  recording.material_id = material.id;
  recording.target_timerange = { start: atUs, duration: durationUs };
  recording.source_timerange = { start: sourceStartUs, duration: sourceDurationUs };
  recording.clip = { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0,
    flip: { horizontal: false, vertical: false }, alpha: 1 };
  recording.uniform_scale = clone(screen.recording.uniform_scale);
  recording.extra_material_refs = [];
  recording.keyframe_refs = [];
  recording.common_keyframes = [];
  recording.enable_video_mask = false;
  setSpeed(doc, recording, sourceDurationUs / durationUs);
  recording.volume = 0;
  recording.source_take_id = material.source_take_id;
  recording.render_index = Number.isFinite(recording.render_index) ? recording.render_index : 2;
  recording.desc = 'layout:screen-recording';
  destination.track.segments = [...(destination.track.segments || []), recording]
    .sort((a, b) => (a.target_timerange?.start || 0) - (b.target_timerange?.start || 0));
  doc.duration = Math.max(Number(doc.duration) || 0, atUs + durationUs);
  renumberTracks(doc);
  return { segment: recording, track: destination.track, index: doc.tracks.indexOf(destination.track), created: destination.created };
}

function sourceSlice(source, target) {
  const targetRange = rangeIntersection(source.target_timerange, target);
  if (!targetRange) return null;
  const sourceRange = source.source_timerange;
  if (!sourceRange || !(source.target_timerange?.duration > 0)) {
    return { target: targetRange, source: { start: 0, duration: targetRange.duration } };
  }
  const speed = sourceRange.duration / source.target_timerange.duration || 1;
  const offset = targetRange.start - source.target_timerange.start;
  return {
    target: targetRange,
    source: {
      start: sourceRange.start + Math.round(offset * speed),
      duration: Math.round(targetRange.duration * speed)
    }
  };
}

function applyFreshMask(doc, segment, maskTemplate, config) {
  const index = materialById(doc);
  const refs = (segment.extra_material_refs || []).filter(id => {
    const item = index.get(id);
    return !(item?.kind === 'common_mask' || item?.value?.type === 'mask');
  });
  const mask = clone(maskTemplate);
  mask.id = mint(`${segment.id}:mask`);
  mask.config = clone(config);
  ensureMaterialArray(doc, 'common_mask').push(mask);
  segment.extra_material_refs = [...refs, mask.id];
  segment.enable_video_mask = true;
}

function buildScreenPip(doc, recording, source, circle, piece) {
  const pip = clone(source.segment);
  pip.id = mint(`${recording.id}:screen-pip:${source.segment.id}:${piece.target.start}:${piece.target.duration}`);
  pip.material_id = source.segment.material_id;
  pip.target_timerange = clone(piece.target);
  pip.source_timerange = clone(piece.source);
  pip.clip = clone(circle.subject.clip);
  pip.uniform_scale = { on: true, value: 1.0 };
  const transitions = new Set((doc.materials.transitions || []).map(material => material.id));
  const index = materialById(doc);
  // The inset's own copies of the face's extras (speed, canvas …), never the face's: the
  // face's mask is replaced by the circle below and its transition stays on the face.
  const keep = (source.segment.extra_material_refs || []).filter(id => !transitions.has(id)
    && !(index.get(id)?.kind === 'common_mask' || index.get(id)?.value?.type === 'mask'));
  pip.extra_material_refs = cloneExtrasFor(doc, source.segment, pip.id, keep);
  delete pip.keyframe_refs;
  delete pip.common_keyframes;
  if (Object.prototype.hasOwnProperty.call(source.segment, SCREEN_ORIGINAL_KEYFRAME_REFS)) {
    pip.keyframe_refs = clone(source.segment[SCREEN_ORIGINAL_KEYFRAME_REFS]);
  } else {
    pip.keyframe_refs = clone(source.segment.keyframe_refs || []);
  }
  if (Object.prototype.hasOwnProperty.call(source.segment, SCREEN_ORIGINAL_KEYFRAMES)) {
    pip.common_keyframes = clone(source.segment[SCREEN_ORIGINAL_KEYFRAMES]);
  } else {
    pip.common_keyframes = clone(source.segment.common_keyframes || []);
  }
  // Source camera values are absolute and would override the inset's new framing.
  pip.common_keyframes = pip.common_keyframes.filter(group => !/KFType(Scale|Position|Rotation)/.test(group.property_type));
  for (const key of [SCREEN_HIDDEN, SCREEN_PARENT, SCREEN_ORIGINAL_ALPHA,
    SCREEN_ORIGINAL_KEYFRAMES, SCREEN_ORIGINAL_KEYFRAME_REFS]) delete pip[key];
  pip.volume = 0;
  pip.desc = 'layout:screen-pip';
  pip.screen_recording_id = recording.id;
  pip.render_index = (recording.render_index || 0) + 3;
  applyFreshMask(doc, pip, circle.subject.maskTemplate, circle.subject.mask);
  return pip;
}

// The desc keeps its historical 'layout:screen-blur' role name (role lookups key on it), but the
// layer is the clear room plate — never a blurred copy of the face (clearBackgroundPlate).
function buildScreenBlur(doc, recording, source, background, piece, index, projectDir = null) {
  const suffix = index ? `:${source.segment.id}:${piece.target.start}` : '';
  const plate = clearBackgroundPlate(doc, background.segmentTemplate, {
    id: mint(`${recording.id}:screen-blur${suffix}`), target: piece.target,
    renderIndex: Math.max(0, (recording.render_index || 0) - 1), desc: 'layout:screen-blur', projectDir });
  if (!plate) return null;
  plate.screen_recording_id = recording.id;
  return { plate, effect: null };
}

/**
 * Apply the complete screen-recording treatment as one operation.
 *
 * Wiring contract for core/CLI: dispatch operation name `layout.screen` to
 * `opLayoutScreen(doc, op, context)`. A media contract (`media`, `at`, `duration`, optional
 * `src`, `srcDur`, `track`, dimensions and `localize`) creates/reuses the recording clip;
 * `op.selector` (or `op.recordingSelector`) selects an existing one. `op.pipSelector` optionally
 * selects the face source; when omitted, the overlapping principal-track clip is used. The
 * operation keeps the recording clip in place and adds/replaces four deterministic layers:
 * `layout:screen-frame`, `layout:screen-pip`, `layout:screen-pip-ring`, and `layout:screen-blur`.
 */
export function opLayoutScreen(doc, op = {}, context = {}) {
  SEED = op.__seed || null;
  const config = presets();
  const screen = screenRecordingFrame();
  const circle = config.layouts.circle;
  const background = config.background;
  const projectDir = context.projectDir || '.';
  const recordingSelector = selectorValue(op.recordingSelector || op.selector);
  // The CLI contract supplies media/at/duration and asks this operation to create the
  // recording. Direct callers may instead point at a recording already present in the draft;
  // both paths feed the same layer-building transaction below.
  // The origin contract gates this operation FIRST — before the preset assets are resolved.
  // layout.screen is the verb that replaces the ffmpeg crop, so a source that was already
  // cropped to the half-frame defeats its whole purpose; refusing it must not depend on
  // whether an unrelated indigo PNG happens to be on this machine (on CI it is not, and the
  // caller got ASSET_NOT_FOUND instead of the reason they actually needed).
  let origin = null;
  if (op.media) {
    const canvasConfig = doc.canvas_config || {};
    origin = assertOrigin({
      file: path.resolve(expandHome(String(op.media))),
      width: op.width == null ? Number(screen.source.width) : Number(op.width),
      height: op.height == null ? Number(screen.source.height) : Number(op.height),
      canvas: [canvasConfig.width || 1080, canvasConfig.height || 1920],
      label: 'layout.screen', projectDir: context.projectDir || null,
      generated: op.generated === true, derivedFrom: op.derivedFrom || null,
      derivedOffset: op.derivedOffset, allowEphemeral: op.allowEphemeral === true,
    });
  }
  if (op.media) {
    assertPortraitWindow(op.width == null ? screen.source.width : op.width,
      op.height == null ? screen.source.height : op.height, 'layout.screen');
  }
  resolveAsset(doc, screen.frame.asset, projectDir);
  resolveAsset(doc, circle.overlay.asset, projectDir);

  let found;
  if (recordingSelector) found = selectSegments(doc, recordingSelector);
  else if (op.media) {
    const created = upsertScreenRecording(doc, op, context, screen, origin);
    found = [{ segment: created.segment, track: created.track, trackIndex: created.index }];
  } else {
    throw new CapcutError('layout.screen requires media/at/duration or selector (the existing recording clip).',
      { code: 'SELECTOR_EMPTY', exitCode: 2 });
  }
  if (!found.length) {
    throw new CapcutError(`layout.screen: no recording segment matched ${JSON.stringify(recordingSelector)}.`,
      { code: 'SELECTOR_EMPTY', exitCode: 2 });
  }
  for (const entry of found) assertScreenRecordingEntry(doc, entry);
  if (found.length > 1 && op.all !== true) {
    throw new CapcutError(`layout.screen: selector matched ${found.length} recording segments; add "all": true.`,
      { code: 'SELECTOR_AMBIGUOUS', exitCode: 2 });
  }
  const targets = op.all === true ? found : found.slice(0, 1);
  const plans = targets.map(entry => {
    const material = (doc.materials?.videos || []).find(item => item.id === entry.segment.material_id);
    if (!material || material.type === 'photo') {
      throw new CapcutError(`layout.screen: recording ${entry.segment.id} has no video material.`,
        { code: 'MISSING_MATERIAL_SOURCE', exitCode: 2 });
    }
    assertPortraitWindow(material.width, material.height, 'layout.screen');
    const cc = doc.canvas_config || {};
    return { recordingEntry: entry, pipSources: resolveScreenPip(doc, entry.segment, op),
      frameClip: screenFrameClip(material.width, material.height, [cc.width || 1080, cc.height || 1920]) };
  });

  const output = [];
  let overBlack = 0;
  for (const { recordingEntry, pipSources, frameClip } of plans) {
    const recording = recordingEntry.segment;
    const recordingTrack = recordingEntry.track;
    removeScreenLayersAt(doc, recording.target_timerange, recording.id);

    // The recording itself is the measured 720x1050 window. A screen treatment deliberately
    // removes any stale mask from a previously split/circle-styled B-roll segment.
    removeMask(doc, recording);
    recording.clip = clone(screen.recording.clip);
    recording.uniform_scale = clone(screen.recording.uniform_scale);
    recording.enable_video_mask = false;
    recording.desc = 'layout:screen-recording';
    recording.screen_recording_id = recording.id;
    // A recording a face layout hid (removeOverlaysOver) shows again: the preset clip above
    // carries no alpha, so only the marker is left to drop.
    delete recording[SCREEN_RECORDING_HIDDEN];

    const backgroundTrack = screenTrack(doc, 'layout-screen-background', recordingTrack, true,
      recording.target_timerange, recording.id);
    const frameTrack = screenTrack(doc, 'layout-screen-frame', recordingTrack, false,
      recording.target_timerange, recording.id);
    const pipTrack = screenTrack(doc, 'layout-screen-pip', frameTrack.track, false,
      recording.target_timerange, recording.id);
    const ringTrack = screenTrack(doc, 'layout-screen-pip-ring', pipTrack.track, false,
      recording.target_timerange, recording.id);

    const frame = buildOverlaySegment(doc, recording, {
      asset: screen.frame.asset,
      role: 'screen-frame',
      clip: frameClip,
      uniformScale: screen.frame.uniform_scale,
      renderIndexOffset: 1,
      ownerId: recording.id,
      segmentTemplate: config.layouts['split-screen'].overlay.segmentTemplate
    }, context);
    frame.uniform_scale = clone(screen.frame.uniform_scale);
    frame.volume = 0;
    frameTrack.track.segments = (frameTrack.track.segments || []).filter(segment =>
      !(sameRange(segment.target_timerange, recording.target_timerange)
        && String(screenLayerOwner(segment) || '') === String(recording.id)));
    frameTrack.track.segments.push(frame);

    const pips = pipSources.flatMap(source => {
      const piece = sourceSlice(source.segment, recording.target_timerange);
      return piece ? [buildScreenPip(doc, recording, source, circle, piece)] : [];
    });
    if (!pips.length) {
      throw new CapcutError('layout.screen: no talking-head segment overlaps the recording; pass pipSelector explicitly.',
        { code: 'PIP_SELECTOR_REQUIRED', exitCode: 2 });
    }
    pipTrack.track.segments = (pipTrack.track.segments || []).filter(segment =>
      !(segment.desc === 'layout:screen-pip'
        && String(screenLayerOwner(segment) || '') === String(recording.id)));
    pipTrack.track.segments.push(...pips);

    const ring = buildOverlaySegment(doc, recording, {
      asset: circle.overlay.asset,
      role: 'screen-pip-ring',
      clip: circle.overlay.clip,
      mask: circle.overlay.mask,
      maskTemplate: circle.overlay.maskTemplate,
      renderIndexOffset: 2,
      ownerId: recording.id,
      segmentTemplate: circle.overlay.segmentTemplate
    }, context);
    ringTrack.track.segments = (ringTrack.track.segments || []).filter(segment => segment.desc !== 'layout:screen-pip-ring'
      || !sameRange(segment.target_timerange, recording.target_timerange)
      || String(screenLayerOwner(segment) || '') !== String(recording.id));
    ringTrack.track.segments.push(ring);

    let wanted = 0;
    const blurs = pipSources.flatMap((source, index) => {
      const piece = sourceSlice(source.segment, recording.target_timerange);
      if (piece) wanted++;
      const built = piece ? buildScreenBlur(doc, recording, source, background, piece, index, context.projectDir || null) : null;
      return built ? [built] : [];
    });
    overBlack += wanted - blurs.length;
    backgroundTrack.track.segments = (backgroundTrack.track.segments || []).filter(segment =>
      !(segment.desc === 'layout:screen-blur'
        && String(screenLayerOwner(segment) || '') === String(recording.id)));
    backgroundTrack.track.segments.push(...blurs.map(({ plate }) => plate));

    for (const lane of [backgroundTrack, frameTrack, pipTrack, ringTrack]) {
      lane.track.segments.sort((a, b) => (a.target_timerange?.start || 0) - (b.target_timerange?.start || 0));
    }
    output.push({
      recording: recording.id,
      pip: pips[0].id,
      frame: frame.id,
      ring: ring.id,
      blur: blurs[0]?.plate.id || null,
      tracks: {
        recording: recordingTrack,
        background: backgroundTrack.track,
        frame: frameTrack.track,
        pip: pipTrack.track,
        ring: ringTrack.track
      }
    });
  }
  for (const { recordingEntry } of plans) hidePrincipalVisual(doc, recordingEntry.segment.target_timerange);
  pruneEmptyScreenHelperTracks(doc);
  renumberTracks(doc);
  for (const layer of output) {
    for (const [role, track] of Object.entries(layer.tracks)) layer.tracks[role] = doc.tracks.indexOf(track);
  }
  return {
    changed: output.length,
    layout: 'screen',
    operation: SCREEN_LAYOUT_OPERATION,
    layers: output,
    // The card sits over the hidden face: with no room plate under it, that is black.
    ...(overBlack ? { warnings: [plateWarning(plateStatus(), overBlack)] } : {}),
  };
}

export function buildLayoutSpec(projectDir, name, opts = {}) {
  if (name === 'screen') {
    const ids = resolveIds(projectDir, opts, { face: false });
    const pipSelector = selectorValue(opts.pipSelector || opts.pipSegmentId);
    return {
      version: 1,
      name: 'layout-screen',
      operations: ids.map(id => ({
        op: SCREEN_LAYOUT_OPERATION,
        selector: { id },
        ...(pipSelector ? { pipSelector } : {})
      }))
    };
  }
  if (name === 'background') {
    const plate = plateStatus();
    if (!plate.ok && !blurredBackgrounds(activeDoc(projectDir)).length) {
      throw new CapcutError(`no room plate (${plate.reason}), so there is nothing to lay. Set brand.background.plate in your profile to a picture of the room.`,
        { code: 'NO_ROOM_PLATE', exitCode: 2 });
    }
    const base = opts.includeTemplate ? { op: 'layout.background', includeTemplate: true } : { op: 'layout.background' };
    const ids = resolveIds(projectDir, opts, { required: false, face: true });
    const operations = ids.length ? ids.map(id => ({ ...base, selector: { id } })) : [base];
    return { version: 1, name: 'layout-background', operations };
  }
  if (name === 'broll') {
    if (opts.row == null) throw new CapcutError('layout broll requires --row (the source row to frame on).', { exitCode: 2 });
    const ids = resolveIds(projectDir, opts, { face: false });
    return { version: 1, name: 'layout-broll',
             operations: ids.map(id => ({ op: 'layout.broll', selector: { id },
                                          row: Number(opts.row), scale: opts.scale ? Number(opts.scale) : undefined,
                                          seam: opts.seam })) };
  }
  if (name === 'auto') {
    const doc = activeDoc(projectDir);
    const rows = layoutAudit(doc, opts.track == null ? null : Number(opts.track), projectDir);
    const changes = rows.filter(r => r.change);
    return { version: 1, name: 'layout-auto',
             operations: changes.map(r => ({ op: 'layout.apply', layout: r.want, selector: { id: r.id } })),
             __audit: rows };
  }
  const config = presets();
  if (!config.layouts[name]) {
    const known = [...new Set([...Object.keys(config.layouts), 'background', 'broll', 'screen', 'auto', 'audit'])];
    throw new CapcutError(`Unknown layout "${name}". Known: ${known.join(', ')}`, { code: 'UNKNOWN_LAYOUT', exitCode: 2 });
  }
  const ids = resolveIds(projectDir, opts, { face: true });
  return {
    version: 1,
    name: `layout-${name}`,
    operations: ids.map(id => ({ op: 'layout.apply', layout: name, selector: { id }, overlay: opts.overlay }))
  };
}

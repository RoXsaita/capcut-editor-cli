import './helpers/sfx-fixture.mjs';   // repoint the SFX palette off this machine — must come first
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { applySpec, cloneOrCopy, CLONE_MIN_BYTES, doctor, isLocalMedia, localizeMedia, readJson, stableJson } from '../src/core.mjs';
import { opClipAdd, opClipFade, opLocalizeAll, opReplaceMedia, parkPresetLeftover } from '../src/add.mjs';
import { tmpDir } from './helpers/tmp.mjs';

function fixture({ duration = 10_000_000, endcard = false, extraTracks = [] } = {}) {
  const temp = tmpDir('capcutctl-add-');
  const project = path.join(temp, 'Add Project');
  const timelineId = 'TIMELINE-ONE';
  const media = path.join(temp, 'face.mp4');
  const broll = path.join(temp, 'screen.mp4');
  fs.writeFileSync(media, 'face-bytes');
  fs.writeFileSync(broll, 'screen-bytes');
  const segs = [{
    id: 'SUBJECT', material_id: 'VIDEO', extra_material_refs: [],
    enable_video_mask: false, speed: 1, volume: 1, render_index: 2, track_render_index: 1,
    desc: 'scene 1',
    source_timerange: { start: 0, duration: 5_000_000 },
    target_timerange: { start: 0, duration: 5_000_000 },
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 }
  }];
  if (endcard) {
    segs.push({
      id: 'ENDCARD', material_id: 'VIDEO', extra_material_refs: [],
      enable_video_mask: false, speed: 1, volume: 1, desc: 'layout:endcard',
      source_timerange: { start: 0, duration: 2_000_000 },
      target_timerange: { start: 8_000_000, duration: 2_000_000 },
      clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 }
    });
  }
  const doc = {
    id: timelineId, name: 'Add Project', duration, fps: 30,
    canvas_config: { ratio: '9:16', width: 1080, height: 1920, background: null },
    materials: {
      videos: [{ id: 'VIDEO', type: 'video', path: media, duration: 60_000_000, width: 1440, height: 2560 }],
      common_mask: [], video_effects: [], speeds: []
    },
    tracks: [
      { id: 'T0', type: 'video', flag: 0, attribute: 0, segments: [] },
      { id: 'T1', type: 'video', flag: 2, attribute: 0, name: 'content', segments: segs },
      ...extraTracks
    ]
  };
  const write = (dir, value) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, f), stableJson(value));
    }
  };
  write(project, doc);
  write(path.join(project, 'Timelines', timelineId), structuredClone(doc));
  fs.writeFileSync(path.join(project, 'Timelines', 'project.json'),
    stableJson({ main_timeline_id: timelineId, timelines: [{ id: timelineId }] }));
  if (endcard) {
    fs.mkdirSync(path.join(project, '.capcutctl'), { recursive: true });
    fs.writeFileSync(path.join(project, '.capcutctl', 'created.json'), stableJson({
      template: 'Preset 3', contentTrack: 1,
      preserved: { start: 8_000_000, end: 10_000_000 }
    }));
  }
  return { temp, project, broll, timelineDir: path.join(project, 'Timelines', timelineId) };
}

const addOp = (f, extra = {}) => ({
  op: 'clip.add',
  media: f.broll,
  at: 1,
  duration: 2,
  src: 10,
  track: 'broll',
  volume: 0,
  desc: 'reading-files',
  width: 1080,
  height: 2652,
  mediaDuration: 1_800_000_000,
  ...extra
});

test('localize copies two screen.mp4 takes under unique parent-prefixed names', () => {
  const f = fixture();
  const dirA = path.join(f.temp, 'take-20260829-123224');
  const dirB = path.join(f.temp, 'Google-Chrome-20260829-124818');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const a = path.join(dirA, 'screen.mp4');
  const b = path.join(dirB, 'screen.mp4');
  fs.writeFileSync(a, 'hermes-bytes-xxxxxxxxxxxxxxx');
  fs.writeFileSync(b, 'chrome-bytes');
  applySpec(f.project, { version: 1, operations: [
    { ...addOp(f, { media: a, at: 1, duration: 1, src: 0, desc: 'hermes' }), localize: true, mediaDuration: 10_000_000 },
    { ...addOp(f, { media: b, at: 3, duration: 1, src: 0, desc: 'chrome' }), localize: true, mediaDuration: 10_000_000 }
  ] }, { forceRunning: true });
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const broll = doc.tracks.find(t => t.name === 'broll').segments;
  const paths = broll.map(s => doc.materials.videos.find(m => m.id === s.material_id).path);
  assert.equal(paths.length, 2);
  assert.notEqual(paths[0], paths[1]);
  assert.match(paths[0], /Resources\/CapcutctlMedia\/take-20260829-123224__screen\.mp4$/);
  assert.match(paths[1], /Resources\/CapcutctlMedia\/Google-Chrome-20260829-124818__screen\.mp4$/);
  assert.equal(fs.readFileSync(paths[0], 'utf8'), 'hermes-bytes-xxxxxxxxxxxxxxx');
  assert.equal(fs.readFileSync(paths[1], 'utf8'), 'chrome-bytes');
});

test('localize hashes a colliding take once, and again only when the take changes', () => {
  const f = fixture();
  const dir = path.join(f.temp, 'Take-20261019-101010');
  fs.mkdirSync(dir);
  const take = path.join(dir, 'screen.mp4');
  fs.writeFileSync(take, 'take-bytes-one');
  let hashed = 0;
  const hash = file => { hashed++; return fs.readFileSync(file).toString('hex'); };
  // The destination is already there (an earlier session localized it): the first look must hash.
  const destination = localizeMedia(f.project, take, undefined, { dryRun: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(take, destination);
  for (let i = 0; i < 3; i++) assert.equal(localizeMedia(f.project, take, undefined, { hash }), destination);
  assert.equal(hashed, 2, 'one comparison (both sides), then the stats answer');

  // Re-recorded in place: same size, new bytes, newer mtime.
  fs.writeFileSync(take, 'take-bytes-two');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(take, later, later);
  const moved = localizeMedia(f.project, take, undefined, { hash });
  assert.equal(hashed, 4, 'the changed take is hashed again');
  assert.notEqual(moved, destination);
  assert.match(path.basename(moved), /__screen__[0-9a-f]{8}\.mp4$/);
  assert.equal(fs.readFileSync(moved, 'utf8'), 'take-bytes-two');
  assert.equal(fs.readFileSync(destination, 'utf8'), 'take-bytes-one', 'the earlier take is never overwritten');
});

test('cloneOrCopy clones on macOS, falls back to a copy when cp fails, and never overwrites', () => {
  const dir = tmpDir('capcutctl-clone-');
  const src = path.join(dir, 'big.bin');
  const bytes = Buffer.alloc(CLONE_MIN_BYTES + 17);
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251;
  fs.writeFileSync(src, bytes);
  if (process.platform === 'darwin') {
    const via = cloneOrCopy(src, path.join(dir, 'clone.bin'));
    assert.equal(via, 'clone');
    assert.ok(fs.readFileSync(path.join(dir, 'clone.bin')).equals(bytes));
  }
  let tried = 0;
  const failing = () => { tried++; throw new Error('cp: clonefile failed'); };
  assert.equal(cloneOrCopy(src, path.join(dir, 'copy.bin'), { platform: 'darwin', exec: failing }), 'copy');
  assert.equal(tried, 1);
  assert.ok(fs.readFileSync(path.join(dir, 'copy.bin')).equals(bytes));
  assert.throws(() => cloneOrCopy(src, path.join(dir, 'copy.bin')), error => error.code === 'EEXIST');
});

test('media.localize relinks every outside video into the project', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  applySpec(f.project, { version: 1, operations: [{ op: 'media.localize' }] }, { forceRunning: true });
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const broll = doc.tracks.find(t => t.name === 'broll').segments[0];
  const mat = doc.materials.videos.find(m => m.id === broll.material_id);
  assert.match(mat.path, /Resources\/CapcutctlMedia\//);
  assert.equal(fs.existsSync(mat.path), true);
});

test('add places a muted clip on a new named overlay below the face, ids match across documents', () => {
  const f = fixture();
  const result = applySpec(f.project, { version: 1, name: 'add', operations: [addOp(f)] }, { forceRunning: true });
  assert.equal(result.committed, true);
  const ids = [];
  for (const dir of [f.project, f.timelineDir]) {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    assert.equal(doc.tracks[0].segments.length, 0, 'main track stays empty');
    const broll = doc.tracks.find(t => t.name === 'broll');
    assert.ok(broll);
    assert.equal(broll.flag, 2);
    assert.equal(broll.segments.length, 1);
    const seg = broll.segments[0];
    ids.push(seg.id);
    assert.equal(seg.desc, 'reading-files');
    assert.equal(seg.volume, 0);
    assert.equal(seg.source_timerange.start, 10_000_000);
    assert.equal(seg.target_timerange.start, 1_000_000);
    assert.equal(seg.target_timerange.duration, 2_000_000);
    const faceIdx = doc.tracks.findIndex(t => t.name === 'content');
    const brollIdx = doc.tracks.indexOf(broll);
    assert.ok(brollIdx < faceIdx, 'broll sits behind the talking head');
  }
  assert.equal(new Set(ids).size, 1);
  const report = doctor(f.project, { checkFiles: true });
  assert.equal(report.errors, 0, report.issues.map(i => i.message).join('; '));
});

test('add under the face by default says so; --layer top goes over it, below the graphics lanes', () => {
  const graphics = () => ({ id: 'TM', type: 'video', flag: 2, attribute: 0, name: 'mograph-1', segments: [] });
  const f = fixture({ extraTracks: [graphics()] });
  const report = applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true })
    .result.find(g => g.group === 'root').operations[0];
  let doc = readJson(path.join(f.project, 'draft_info.json'));
  assert.deepEqual(doc.tracks.map(t => t.name || t.id), ['T0', 'broll', 'content', 'mograph-1']);
  assert.equal(report.underPrincipal, true);
  assert.equal(report.hint, 'run capcutctl layout auto');

  const top = applySpec(f.project, { version: 1, operations: [addOp(f, { track: 'over', layer: 'top', desc: 'over' })] },
    { forceRunning: true }).result.find(g => g.group === 'root').operations[0];
  assert.equal(top.underPrincipal, undefined);
  doc = readJson(path.join(f.project, 'draft_info.json'));
  assert.deepEqual(doc.tracks.map(t => t.name || t.id), ['T0', 'broll', 'content', 'over', 'mograph-1']);
  const rank = name => doc.tracks.find(t => t.name === name).segments.map(s => s.track_render_index);
  assert.ok(rank('broll')[0] < rank('content')[0] && rank('content')[0] < rank('over')[0], 'render order follows the stack');
  assert.equal(doctor(f.project).errors, 0);

  // A track on the other side of the face is never silently reused under another --layer.
  assert.throws(() => applySpec(f.project, { version: 1, operations: [addOp(f, { at: 6, layer: 'top' })] }, { forceRunning: true }),
    err => err.code === 'TRACK_PLACEMENT');
  assert.throws(() => applySpec(f.project, { version: 1, operations: [addOp(f, { track: 'over', at: 6, layer: 'under-face' })] },
    { forceRunning: true }), err => err.code === 'TRACK_PLACEMENT');

  // With no graphics lane, a top track goes to the top of the stack.
  const g = fixture();
  applySpec(g.project, { version: 1, operations: [addOp(g, { layer: 'top' })] }, { forceRunning: true });
  assert.deepEqual(readJson(path.join(g.project, 'draft_info.json')).tracks.map(t => t.name || t.id), ['T0', 'content', 'broll']);
});

test('add refuses overlap on the named overlay rather than committing a warning', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [addOp(f, { at: 2, desc: 'overlap' })] }, { forceRunning: true }),
    err => err.code === 'CLIP_OVERLAP' && /clip\.add: 2-4s overlaps .* \(1-3s\) on track "broll"/.test(err.message)
  );
});

test('two clips whose times meet but for a rounding are neighbours, not an overlap', () => {
  const f = fixture();
  const run = (...operations) => applySpec(f.project, { version: 1, operations }, { forceRunning: true });
  const clips = () => readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments;
  const span = s => [s.target_timerange.start, s.target_timerange.duration, s.source_timerange.duration, s.speed];
  run(addOp(f, { at: 1, duration: 2.066667, src: 0, srcDur: 4.133334, id: 'A' }),
    addOp(f, { at: 5.066667, duration: 1, src: 0, id: 'C' }), addOp(f, { at: 3.066666, duration: 2.000002, src: 0, id: 'B' }));
  assert.deepEqual(clips().map(s => [s.id, ...span(s)]), [
    ['A', 1_000_000, 2_066_667, 4_133_334, 2], ['B', 3_066_667, 2_000_000, 2_000_000, 1], ['C', 5_066_667, 1_000_000, 1_000_000, 1]]);
  assert.deepEqual(doctor(f.project).issues.filter(i => i.code === 'TRACK_OVERLAP'), []);
  // A shifted clip keeps its length and moves on, or stays back, by the same sliver.
  run({ op: 'clip.shift', selector: { id: 'C' }, by: 2 });
  run({ op: 'clip.shift', selector: { id: 'B' }, by: 1.99999 });
  assert.deepEqual(span(clips().find(s => s.id === 'B')), [5_066_657, 2_000_000, 2_000_000, 1]);
  run({ op: 'clip.shift', selector: { id: 'C' }, by: -0.00002 });
  assert.equal(clips().find(s => s.id === 'C').target_timerange.start, 7_066_657);
  run({ op: 'clip.trim', selector: { id: 'B' }, src: [0, 2.00001], retime: true });
  assert.equal(clips().find(s => s.id === 'B').target_timerange.duration, 2_000_000);
  assert.throws(() => run({ op: 'clip.shift', selector: { id: 'C' }, by: -0.02 }), { code: 'CLIP_OVERLAP' }, 'more than half a frame');
});

test('a shifted clip never lies over a neighbour, not by a sliver either', () => {
  const f = fixture();
  const run = (...operations) => applySpec(f.project, { version: 1, operations }, { forceRunning: true });
  // Free on the track: 0-1.99 s and 4-5.99 s. The clip is 2 s long.
  run(addOp(f, { at: 1.99, duration: 2.01, src: 0, id: 'A' }), addOp(f, { at: 5.99, duration: 1, src: 0, id: 'C' }),
    addOp(f, { at: 8, duration: 2, src: 0, id: 'B' }));
  for (const by of [-4, -4.005, -4.01, -8]) {
    assert.throws(() => run({ op: 'clip.shift', selector: { id: 'B' }, by }), { code: 'CLIP_OVERLAP' }, `by ${by}`);
  }
});

test('numeric --track does not create a track', () => {
  const f = fixture();
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [addOp(f, { track: 9 })] }, { forceRunning: true }),
    err => err.code === 'TRACK_MISSING' || /never creates/.test(err.message)
  );
});

test('add past the end slides the preserved endcard and rewrites created.json', () => {
  const f = fixture({ duration: 10_000_000, endcard: true });
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 8, duration: 3, src: 0 })] }, { forceRunning: true });
  const created = readJson(path.join(f.project, '.capcutctl', 'created.json'));
  assert.equal(created.preserved.start, 11_000_000);
  assert.equal(created.preserved.end, 13_000_000);
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const endcard = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'ENDCARD');
  assert.equal(endcard.target_timerange.start, 11_000_000);
  const clip = doc.tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(clip.target_timerange.start, 8_000_000);
  assert.equal(clip.target_timerange.duration, 3_000_000);
  assert.ok(clip.target_timerange.start + clip.target_timerange.duration <= doc.duration);
  assert.equal(doctor(f.project).errors, 0);
});

test('replace-media keeps keyframes and does not clone the segment', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const before = readJson(path.join(f.project, 'draft_info.json'));
  const seg = before.tracks.find(t => t.name === 'broll').segments[0];
  seg.common_keyframes = [{ property_type: 'KFTypeScaleX', keyframe_list: [
    { time_offset: 10_000_000, values: [1] },
    { time_offset: 10_200_000, values: [2.4] }
  ] }];
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    d.tracks.find(t => t.name === 'broll').segments[0].common_keyframes = seg.common_keyframes;
    fs.writeFileSync(path.join(dir, 'draft_info.json'), stableJson(d));
    fs.writeFileSync(path.join(dir, 'draft_info.json.bak'), stableJson(d));
    fs.writeFileSync(path.join(dir, 'template-2.tmp'), stableJson(d));
  }
  const other = path.join(f.temp, 'other.mp4');
  fs.writeFileSync(other, 'other');
  applySpec(f.project, { version: 1, operations: [{
    op: 'replace.media', selector: { id: seg.id }, path: other,
    width: 1080, height: 1920, mediaDuration: 20_000_000
  }] }, { forceRunning: true });
  const after = readJson(path.join(f.project, 'draft_info.json'));
  const next = after.tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(next.id, seg.id);
  assert.equal(next.common_keyframes[0].keyframe_list[1].values[0], 2.4);
  const mat = after.materials.videos.find(m => m.id === next.material_id);
  assert.equal(mat.path, other);
  assert.equal(mat.width, 1080);
});

test('replace-media --derived-offset moves the source window and its keys into the derived file', () => {
  const setup = () => {
    const f = fixture();
    applySpec(f.project, { version: 1, operations: [addOp(f, { src: 30 })] }, { forceRunning: true });
    const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
    applySpec(f.project, { version: 1, operations: [
      { op: 'keyframe.scale', selector: { id }, path: [{ t: 30.5, v: [1.2, 1.2, 0, 0] }], ease: false }] }, { forceRunning: true });
    const trimmed = path.join(f.temp, 'screen-trimmed.mp4');
    fs.writeFileSync(trimmed, 'trimmed-bytes');
    const swap = extra => ({ op: 'replace.media', selector: { id }, path: trimmed, derivedFrom: f.broll,
      width: 1080, height: 2652, mediaDuration: 100_000_000, ...extra });
    const clip = () => readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
    return { f, swap, clip };
  };

  const a = setup();
  applySpec(a.f.project, { version: 1, operations: [a.swap({ derivedOffset: 25, remapDerivedWindow: true })] }, { forceRunning: true });
  const timeline = readJson(path.join(a.f.timelineDir, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  for (const seg of [a.clip(), timeline]) {
    assert.deepEqual(seg.source_timerange, { start: 5_000_000, duration: 2_000_000 });
    for (const block of seg.common_keyframes) assert.deepEqual(block.keyframe_list.map(k => k.time_offset), [5_500_000]);
  }
  assert.equal(doctor(a.f.project).errors, 0);

  const b = setup();
  assert.throws(() => applySpec(b.f.project, { version: 1, operations: [b.swap({ derivedOffset: 31, remapDerivedWindow: true })] },
    { forceRunning: true }), err => err.code === 'SOURCE_BEFORE_START');
  assert.equal(b.clip().source_timerange.start, 30_000_000);

  // Recorded but not remapped when the flag is absent (blur and denoise derive full-length files).
  applySpec(b.f.project, { version: 1, operations: [b.swap({ derivedOffset: 25 })] }, { forceRunning: true });
  assert.equal(b.clip().source_timerange.start, 30_000_000);
  assert.equal(b.clip().common_keyframes[0].keyframe_list[0].time_offset, 30_500_000);
});

test('replace.media all replaces every selected segment and removes stale origin metadata', () => {
  const f = fixture({ endcard: true });
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  Object.assign(doc.materials.videos[0], { capcutctl_origin: 'derived', derived_from_path: '/old/original.mp4',
    derived_from_offset: 12, capcutctl_preframed: true });
  const result = opReplaceMedia(doc, { path: f.broll, selector: {}, all: true, width: 1920, height: 1080,
    mediaDuration: 10_000_000, __seed: 'all-replace' }, { projectDir: f.project });
  assert.equal(result.changed, 2);
  for (const segment of doc.tracks[1].segments) {
    const material = doc.materials.videos.find(m => m.id === segment.material_id);
    assert.equal(material.path, f.broll);
    assert.equal(material.capcutctl_origin, 'capture');
    assert.equal(material.derived_from_path, undefined);
    assert.equal(material.derived_from_offset, undefined);
    assert.equal(material.capcutctl_preframed, undefined);
  }
});

test('nonfinite fade times are rejected before invalid materials are added', () => {
  const f = fixture();
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  for (const invalid of [NaN, Infinity, -Infinity, 1e20]) {
    assert.throws(() => opClipFade(doc, { selector: { id: 'SUBJECT' }, in: invalid }),
      error => error.code === 'BAD_TIME');
  }
  assert.equal(doc.materials.audio_fades, undefined);
});

test('add past the end slides the endcard on root AND the timeline, not just created.json', () => {
  const f = fixture({ duration: 10_000_000, endcard: true });
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 8, duration: 3, src: 0 })] }, { forceRunning: true });
  for (const dir of [f.project, f.timelineDir]) {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    const endcard = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'ENDCARD');
    assert.equal(endcard.target_timerange.start, 11_000_000, dir);
  }
});

test('dry-run add does not rewrite created.json', () => {
  const f = fixture({ duration: 10_000_000, endcard: true });
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 8, duration: 3, src: 0 })] }, { forceRunning: true, dryRun: true });
  const created = readJson(path.join(f.project, '.capcutctl', 'created.json'));
  assert.equal(created.preserved.start, 8_000_000);
  assert.equal(created.preserved.end, 10_000_000);
});

test('a dry run takes a file from outside the project for each live copy, and copies nothing', () => {
  const f = fixture();
  const file = { width: 1080, height: 1920, mediaDuration: 60_000_000, localize: true };
  for (const op of [
    addOp(f, { localize: true }),
    { op: 'layout.screen', media: f.broll, at: 1, duration: 2, ...file, width: 720, height: 1050 },
    { op: 'replace.media', selector: { id: 'SUBJECT' }, path: f.broll, ...file },
    { op: 'material.relink', selector: { id: 'VIDEO' }, path: f.broll, localize: true },
  ]) {
    const { result, changedGroups } = applySpec(f.project, { version: 1, operations: [op] }, { forceRunning: true, dryRun: true });
    assert.equal(changedGroups.length, 2, `${op.op} plans both copies`);
    assert.equal(result.length, 2);
  }
  assert.equal(fs.existsSync(path.join(f.project, 'Resources')), false);
  // The real run still refuses a file that is not there, also one that would lie inside the project.
  for (const media of [path.join(f.temp, 'none.mp4'), path.join(f.project, 'none.mp4')]) {
    assert.throws(() => localizeMedia(f.project, media), { code: 'MISSING_SOURCE' });
  }
  assert.throws(() => localizeMedia(f.project, path.join(f.temp, 'none.mp4'), undefined, { dryRun: true }), { code: 'MISSING_SOURCE' });
});

test('shift past the end extends and slides the preserved window', () => {
  const f = fixture({ duration: 10_000_000, endcard: true });
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 1, duration: 2 })] }, { forceRunning: true });
  const before = readJson(path.join(f.project, 'draft_info.json'));
  const id = before.tracks.find(t => t.name === 'broll').segments[0].id;
  applySpec(f.project, { version: 1, operations: [{ op: 'clip.shift', selector: { id }, by: 7 }] }, { forceRunning: true });
  const created = readJson(path.join(f.project, '.capcutctl', 'created.json'));
  assert.equal(created.preserved.start, 10_000_000);
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const clip = doc.tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(clip.target_timerange.start, 8_000_000);
  const endcard = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'ENDCARD');
  assert.equal(endcard.target_timerange.start, 10_000_000);
  assert.equal(doctor(f.project).errors, 0);
});

test('trim rewrites the source window and speed', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  applySpec(f.project, { version: 1, operations: [{ op: 'clip.trim', selector: { id }, src: [20, 28] }] }, { forceRunning: true });
  const seg = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(seg.source_timerange.start, 20_000_000);
  assert.equal(seg.source_timerange.duration, 8_000_000);
  assert.equal(seg.speed, 4);
});

test('trim reports the speed change and the old window on a B-roll clip', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  const result = applySpec(f.project, { version: 1, operations: [{ op: 'clip.trim', selector: { id }, src: [20, 28] }] }, { forceRunning: true });
  const report = result.result.find(g => g.group === 'root').operations[0];
  assert.equal(report.speedChanged, true);
  assert.equal(report.speedFrom, 1);
  assert.equal(report.speed, 4);
  assert.deepEqual(report.was, [10, 12]);
  assert.deepEqual(report.target, [1, 3]);
});

test('trim keeps the talking head at 1x: another length refuses, a slip or --retime does not', () => {
  const f = fixture();
  const draft = path.join(f.project, 'draft_info.json');
  const before = fs.readFileSync(draft, 'utf8');
  const trimFace = extra => ({ op: 'clip.trim', selector: { id: 'SUBJECT' }, ...extra });
  assert.throws(() => applySpec(f.project, { version: 1, operations: [trimFace({ src: [0, 6] })] }, { forceRunning: true }),
    err => err.code === 'PRINCIPAL_TRACK' && /faces stay 1x/i.test(err.message) && /--retime/.test(err.message));
  assert.equal(fs.readFileSync(draft, 'utf8'), before, 'a refused trim leaves the draft untouched');

  applySpec(f.project, { version: 1, operations: [trimFace({ src: [2, 7] })] }, { forceRunning: true });
  let face = readJson(draft).tracks.find(t => t.name === 'content').segments[0];
  assert.equal(face.speed, 1);
  assert.deepEqual([face.source_timerange.start, face.target_timerange.duration], [2_000_000, 5_000_000]);

  const result = applySpec(f.project, { version: 1, operations: [trimFace({ src: [2, 8], retime: true })] }, { forceRunning: true });
  const report = result.result.find(g => g.group === 'root').operations[0];
  assert.deepEqual(report.target, [0, 6]);
  assert.equal(report.speedChanged, false);
  face = readJson(draft).tracks.find(t => t.name === 'content').segments[0];
  assert.equal(face.speed, 1);
  assert.equal(face.target_timerange.duration, 6_000_000);
  assert.equal(doctor(f.project).errors, 0);
});

test('trim --retime on a mid-track face clip refuses: no gap or overlap on the talking-head track', () => {
  const f = fixture();
  for (const dir of [f.project, f.timelineDir]) {
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      const doc = readJson(file);
      const face = doc.tracks.find(t => t.name === 'content').segments;
      face.push({ ...structuredClone(face[0]), id: 'SUBJECT-2', desc: 'scene 2',
        source_timerange: { start: 10_000_000, duration: 5_000_000 }, target_timerange: { start: 5_000_000, duration: 5_000_000 } });
      fs.writeFileSync(file, stableJson(doc));
    }
  }
  const draft = path.join(f.project, 'draft_info.json');
  const before = fs.readFileSync(draft, 'utf8');
  const retime = src => ({ version: 1, operations: [{ op: 'clip.trim', selector: { id: 'SUBJECT' }, src, retime: true }] });
  assert.throws(() => applySpec(f.project, retime([0, 4]), { forceRunning: true }),
    err => err.code === 'PRINCIPAL_TRACK' && /SUBJECT-2/.test(err.message) && /a gap/.test(err.message));
  assert.equal(fs.readFileSync(draft, 'utf8'), before, 'a refused retime leaves the draft untouched');
  // The last face clip may still change length: nothing follows it.
  applySpec(f.project, { version: 1, operations: [{ op: 'clip.trim', selector: { id: 'SUBJECT-2' }, src: [10, 16], retime: true }] }, { forceRunning: true });
  const last = readJson(draft).tracks.find(t => t.name === 'content').segments.find(s => s.id === 'SUBJECT-2');
  assert.equal(last.target_timerange.duration, 6_000_000);
});

test('trim --retime refuses to grow a clip over its neighbour', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f), addOp(f, { at: 4, desc: 'second' })] }, { forceRunning: true });
  const first = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  assert.throws(() => applySpec(f.project, { version: 1, operations: [
    { op: 'clip.trim', selector: { id: first }, src: [10, 14], retime: true }] }, { forceRunning: true }),
  err => err.code === 'CLIP_OVERLAP');
});

test('fade clones a harvested audio_fade extra onto the clip, same id on both documents', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  applySpec(f.project, { version: 1, operations: [{ op: 'clip.fade', selector: { id }, in: 0.08, out: 0.12 }] }, { forceRunning: true });
  const fadeIds = [];
  for (const dir of [f.project, f.timelineDir]) {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    const seg = doc.tracks.find(t => t.name === 'broll').segments[0];
    const fades = doc.materials.audio_fades;
    assert.equal(fades.length, 1);
    assert.equal(fades[0].type, 'audio_fade');
    assert.equal(fades[0].fade_type, 0);
    assert.equal(fades[0].fade_in_duration, 80_000);
    assert.equal(fades[0].fade_out_duration, 120_000);
    assert.ok(seg.extra_material_refs.includes(fades[0].id));
    fadeIds.push(fades[0].id);
  }
  assert.equal(new Set(fadeIds).size, 1);
});

test('scale keyframe offsets are absolute source positions, not 0', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 1, duration: 4, src: 90 })] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  applySpec(f.project, { version: 1, operations: [{
    op: 'keyframe.scale', selector: { id }, at: 1.0, to: 2.4, hold: 0, ramp: 0.2
  }] }, { forceRunning: true });
  const seg = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  const list = seg.common_keyframes[0].keyframe_list;
  assert.equal(seg.common_keyframes[0].property_type, 'KFTypeScaleX');
  assert.equal(list[0].time_offset, 90_000_000);
  assert.equal(list[1].time_offset, 90_200_000);
  assert.equal(list[1].values[0], 2.4);
});

test('scale keyframe refuses two keys that clamp to the same offset', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 1, duration: 2, src: 90 })] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [{
      op: 'keyframe.scale', selector: { id }, at: 3.0, to: 2.4, hold: 0, ramp: 0.2
    }] }, { forceRunning: true }),
    err => err.code === 'KEYFRAME_CLAMPED' || /clamp/.test(err.message)
  );
});

/* ---- regressions from the 2026-08-26 review ---- */

test('two adds in one spec slide the endcard once each, not twice', () => {
  const f = fixture({ duration: 10_000_000, endcard: true });
  applySpec(f.project, {
    version: 1,
    operations: [
      addOp(f, { at: 6, duration: 3, track: 'brollA' }),     // ends 9s: pushes 8 -> 9
      addOp(f, { at: 9, duration: 1, track: 'brollB' })      // ends 10s: pushes 9 -> 10
    ]
  }, { forceRunning: true });
  for (const file of [path.join(f.project, 'draft_info.json'), path.join(f.timelineDir, 'draft_info.json')]) {
    const endcard = readJson(file).tracks.flatMap(t => t.segments).find(s => s.id === 'ENDCARD');
    assert.equal(endcard.target_timerange.start, 10_000_000, file);
  }
  const created = readJson(path.join(f.project, '.capcutctl', 'created.json'));
  assert.deepEqual(created.preserved, { start: 10_000_000, end: 12_000_000 });
  assert.equal(doctor(f.project).errors, 0);
});

test('a clip wholly inside the endcard does not push it, however often it is nudged', () => {
  const f = fixture({ duration: 12_000_000, endcard: true });
  // Park a clip inside the endcard window by hand — adding it through clip.add would slide
  // the endcard out from under it, which is the legitimate case, not the one under test.
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    const inside = structuredClone(d.tracks[1].segments[0]);
    inside.id = 'INSIDE';
    inside.target_timerange = { start: 8_500_000, duration: 1_000_000 };
    inside.source_timerange = { start: 0, duration: 1_000_000 };
    d.tracks.push({ id: 'T2', type: 'video', flag: 2, attribute: 0, name: 'inside', segments: [inside] });
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  }
  const before = readJson(path.join(f.project, '.capcutctl', 'created.json')).preserved;
  for (const by of [0.001, 0.001, 0.001]) {
    assert.throws(
      () => applySpec(f.project, { version: 1, operations: [{ op: 'clip.shift', selector: { id: 'INSIDE' }, by }] }, { forceRunning: true }),
      /INSIDE_ENDCARD|already sits inside the endcard/, `nudge ${by}`);
  }
  assert.deepEqual(readJson(path.join(f.project, '.capcutctl', 'created.json')).preserved, before);
  assert.equal(doctor(f.project).errors, 0);
});

test('no verb will touch the flag=0 main track', async () => {
  const { resolveClip } = await import('../src/add.mjs');
  const { loadProject } = await import('../src/core.mjs');
  const f = fixture();
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    const onMain = structuredClone(d.tracks[1].segments[0]);
    onMain.id = 'ON-MAIN';
    d.tracks[0].segments = [onMain];
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  }
  const doc = loadProject(f.project).groups.find(g => g.name === 'root').doc;

  // resolveClip is the single gate every verb resolves through — remove / volume / trim /
  // shift / fade / keyframe all reach a segment this way. It used to filter on track TYPE
  // only, so all six could edit the cover track that is supposed to stay empty.
  assert.throws(() => resolveClip(doc, { id: 'ON-MAIN' }), /MAIN_TRACK|main\/cover track/);
  assert.throws(() => resolveClip(doc, { at: 2, track: '0' }), /MAIN_TRACK|main\/cover track/);
  assert.throws(() => resolveClip(doc, { at: 2, track: 0 }), /MAIN_TRACK|main\/cover track/);

  // and the main track is invisible to an unfiltered --at, rather than silently ambiguous
  assert.equal(resolveClip(doc, { at: 2 }).trackIndex, 1);

  for (const op of [
    { op: 'clip.shift', selector: { id: 'ON-MAIN' }, by: 1 },
    { op: 'clip.trim', selector: { id: 'ON-MAIN' }, src: [1, 3] },
    { op: 'clip.fade', selector: { id: 'ON-MAIN' }, in: 0.1 },
    { op: 'keyframe.scale', selector: { id: 'ON-MAIN' }, to: 2, hold: 1 }
  ]) {
    assert.throws(
      () => applySpec(f.project, { version: 1, operations: [op] }, { forceRunning: true }),
      /MAIN_TRACK|main\/cover track/, op.op);
  }
  const still = readJson(path.join(f.project, 'draft_info.json'));
  assert.equal(still.tracks[0].segments.length, 1);
  assert.equal(still.tracks[0].segments[0].target_timerange.start, 0);
});

test('rule zero guards the VIDEO cover track, not the flag=0 audio and text lanes', async () => {
  const { resolveClip } = await import('../src/add.mjs');
  const { loadProject } = await import('../src/core.mjs');
  const f = fixture();
  // CapCut writes flag=0 on every audio and text track by convention — verified across the
  // hand-cut drafts. Guarding
  // on flag===0 alone therefore made polish's own SFX lane, the music bed and the endcard
  // text unreachable: shift / volume / remove / fade all refused them as "the cover", so the
  // only way to nudge a sound was by hand in the CapCut UI.
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    const cue = structuredClone(d.tracks[1].segments[0]);
    cue.id = 'SFX-CUE';
    cue.target_timerange = { start: 2_000_000, duration: 400_000 };
    d.tracks.push({ id: 'SFX-LANE', type: 'audio', flag: 0, name: 'polish-sfx', segments: [cue] });
    const label = structuredClone(cue);
    label.id = 'ENDCARD-TEXT';
    d.tracks.push({ id: 'TEXT-LANE', type: 'text', flag: 0, name: 'sig-endcard', segments: [label] });
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  }
  const doc = loadProject(f.project).groups.find(g => g.name === 'root').doc;

  assert.equal(resolveClip(doc, { id: 'SFX-CUE' }).segment.id, 'SFX-CUE');
  assert.equal(resolveClip(doc, { at: 2.1, track: 'polish-sfx' }).segment.id, 'SFX-CUE');
  assert.equal(resolveClip(doc, { at: 2.1, track: 'sig-endcard' }).segment.id, 'ENDCARD-TEXT');
  // reachable by explicit index too, the way --track N addresses a lane
  assert.equal(resolveClip(doc, { at: 2.1, track: 2 }).segment.id, 'SFX-CUE');
  // and rule zero still holds for the one track it is actually about
  assert.throws(() => resolveClip(doc, { at: 2, track: 0 }), /MAIN_TRACK|main\/cover track/);
});

test('an added clip records its speed on the speed material, so pace can read it', () => {
  const f = fixture();
  // The template MUST carry a non-1x speed material, or this test cannot fail: writing the
  // speed through to the template's own material (the bug) still leaves the clone reading 1x
  // when the template already said 1x.
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    d.materials.speeds = [{ id: 'SPEED', type: 'speed', speed: 0.44, mode: 0, curve_speed: null }];
    d.tracks[1].segments[0].extra_material_refs = ['SPEED'];
    d.tracks[1].segments[0].speed = 0.44;
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  }
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 1, duration: 2, srcDur: 8 })] }, { forceRunning: true });
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const seg = doc.tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(seg.speed, 4);
  const speeds = (doc.materials.speeds || []).filter(m => seg.extra_material_refs.includes(m.id));
  assert.ok(speeds.length, 'the added clip has no speed material at all');
  for (const m of speeds) assert.equal(m.speed, 4, 'speed material still reports the template value');
  // and the template it was cloned from must be untouched
  assert.equal(doc.materials.speeds.find(m => m.id === 'SPEED').speed, 0.44,
    'writing the new clip\'s speed changed the template clip\'s speed');
  assert.equal(doctor(f.project).errors, 0);
});

test('--src defaults to the start of the media, not to the timeline position', () => {
  const f = fixture({ duration: 60_000_000 });
  applySpec(f.project, { version: 1, operations: [addOp(f, { at: 30, duration: 2, src: undefined })] }, { forceRunning: true });
  const seg = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(seg.source_timerange.start, 0);
});

test('--cover and --src-dur together are refused rather than one silently winning', () => {
  const f = fixture();
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [addOp(f, { cover: [2, 6], srcDur: 8 })] }, { forceRunning: true }),
    /BAD_SOURCE_WINDOW|not both/);
});

test('a template segment with two extras of one kind does not mint one id twice', () => {
  const f = fixture();
  for (const dir of [f.project, f.timelineDir]) {
    const d = readJson(path.join(dir, 'draft_info.json'));
    d.materials.canvases = [
      { id: 'CANVAS-A', type: 'canvas_color', color: '' },
      { id: 'CANVAS-B', type: 'canvas_color', color: '' }
    ];
    d.tracks[1].segments[0].extra_material_refs = ['CANVAS-A', 'CANVAS-B'];
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
      fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  }
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const ids = (doc.materials.canvases || []).map(m => m.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate canvas ids: ${ids}`);
  assert.equal(doctor(f.project).errors, 0);
});

test('replace-media and trim refuse upfront instead of rolling the transaction back', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const id = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0].id;
  const short = path.join(f.temp, 'short.mp4');
  fs.writeFileSync(short, 'short-bytes');

  // a window past the end of the new file, without --retime
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [
      { op: 'replace.media', selector: { id }, path: short, mediaDuration: 1_000_000 }] }, { forceRunning: true }),
    /SOURCE_AFTER_END|--retime/);

  // a file that is not there at all
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [
      { op: 'replace.media', selector: { id }, path: path.join(f.temp, 'gone.mp4') }] }, { forceRunning: true }),
    /MISSING_MEDIA|does not exist/);

  // a selector that matches more than one clip
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [
      { op: 'replace.media', selector: {}, path: short, mediaDuration: 1_000_000 }] }, { forceRunning: true }),
    /SELECTOR_AMBIGUOUS|matched \d+ segments/);

  // a window that is past the end only by rounding to milliseconds ends with the file
  applySpec(f.project, { version: 1, operations: [{ op: 'clip.trim', selector: { id }, src: [0, 4] }] }, { forceRunning: true });
  applySpec(f.project, { version: 1, operations: [
    { op: 'replace.media', selector: { id }, path: short, mediaDuration: 3_999_600 }] }, { forceRunning: true });
  const cut = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  assert.equal(cut.source_timerange.start + cut.source_timerange.duration, 3_999_600);
  const ends = ops => { applySpec(f.project, { version: 1, operations: ops }, { forceRunning: true });
    return readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments.map(s => s.source_timerange.start + s.source_timerange.duration); };
  assert.deepEqual(ends([{ op: 'clip.trim', selector: { id }, src: [1, 4] }]), [3_999_600], 'trim');
  assert.deepEqual(ends([addOp(f, { media: short, at: 6, src: 2, duration: 2, mediaDuration: 3_999_600, desc: 'last second' })]), [3_999_600, 3_999_600], 'add');

  // and a trim past the end of the material
  assert.throws(
    () => applySpec(f.project, { version: 1, operations: [{ op: 'clip.trim', selector: { id }, src: [0, 9000] }] }, { forceRunning: true }),
    /SOURCE_AFTER_END|exceeds/);

  assert.equal(doctor(f.project).errors, 0);
});

/** A project dir carrying only the sidecar the park reads. */
function parked({ start, end }) {
  const temp = tmpDir('capcutctl-park-');
  fs.mkdirSync(path.join(temp, '.capcutctl'), { recursive: true });
  fs.writeFileSync(path.join(temp, '.capcutctl', 'created.json'),
    JSON.stringify({ preserved: { start, end } }));
  return temp;
}

test('parking the leftover measures duration from the segments it moved', () => {
  // created.json said the parts bin ended at 48s; the user had since dragged a clip in it
  // out to 60s, which is what the parts bin is FOR. The duration floor came from the stale
  // sidecar, so the shifted clip landed past doc.duration: SEGMENT_AFTER_END, and the whole
  // wrap/zoom transaction rolled back.
  const projectDir = parked({ start: 40_000_000, end: 48_000_000 });
  const seg = (id, start, dur) => ({ id, material_id: 'V', extra_material_refs: [],
    target_timerange: { start, duration: dur }, source_timerange: { start: 0, duration: dur } });
  const doc = {
    duration: 60_000_000,
    materials: { videos: [{ id: 'V', type: 'video', path: '/a/cam.mp4' }] },
    tracks: [
      { type: 'video', id: 't0', flag: 0, segments: [] },
      { type: 'video', id: 'face', segments: [seg('FACE', 0, 38_000_000)] },
      { type: 'video', id: 'bin', segments: [seg('LEFTOVER', 45_000_000, 15_000_000)] },
    ],
  };

  const r = parkPresetLeftover(doc, { projectDir, shared: {} }, {});
  assert.ok(r.slid > 0, 'the leftover was parked');
  const end = Math.max(...doc.tracks.flatMap(t => t.segments)
    .map(s => s.target_timerange.start + s.target_timerange.duration));
  assert.equal(end, 60_000_000 + r.slid);
  assert.ok(doc.duration >= end, `duration ${doc.duration} must cover the parked leftover at ${end}`);
});

test('localizing does not copy an un-relinked sibling back over the relink', () => {
  // CapCut repeats material ids. The pass that makes the duplicates agree picked its winner
  // by `duration > 0` alone, so a sibling still pointing at a file that no longer exists —
  // the very condition localize is run to fix — overwrote the path just localized.
  const temp = tmpDir('capcutctl-loc-');
  const project = path.join(temp, 'Project');
  fs.mkdirSync(project, { recursive: true });
  const take = path.join(temp, 'take-a');
  fs.mkdirSync(take);
  const source = path.join(take, 'screen.mp4');
  fs.writeFileSync(source, 'take-a-bytes');

  const doc = { materials: { videos: [
    { id: 'DUP', type: 'video', path: source, duration: 0 },
    { id: 'DUP', type: 'video', path: path.join(temp, 'gone.mp4'), duration: 5_000_000 },
  ] } };
  opLocalizeAll(doc, {}, { projectDir: project });

  const [a, b] = doc.materials.videos;
  assert.equal(a.path, b.path, 'the duplicates still agree');
  assert.ok(isLocalMedia(project, a.path), `${a.path} should sit inside the project`);
  assert.ok(fs.existsSync(a.path));
  assert.equal(a.duration, 5_000_000, 'the only duration we had is not thrown away');
});

test('two different takes with the same name and the same size get different files', () => {
  // Byte size alone decided whether a colliding destination could be reused, and the copy
  // went ahead either way — so the second take silently overwrote the first and every
  // material already pointing there played the wrong footage.
  const temp = tmpDir('capcutctl-collide-');
  const project = path.join(temp, 'Project');
  fs.mkdirSync(project, { recursive: true });
  const make = (root, bytes) => {
    const dir = path.join(temp, root, 'take');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'screen.mp4');
    fs.writeFileSync(file, bytes);
    return file;
  };
  const one = make('a', 'AAAA');
  const two = make('b', 'BBBB');                 // same parent name, same basename, same size

  const destOne = localizeMedia(project, one);
  const destTwo = localizeMedia(project, two);
  assert.notEqual(destOne, destTwo, 'the second take must not claim the first take\'s file');
  assert.equal(fs.readFileSync(destOne, 'utf8'), 'AAAA');
  assert.equal(fs.readFileSync(destTwo, 'utf8'), 'BBBB');

  // and localizing the same source again resolves to the file it already made
  assert.equal(localizeMedia(project, one), destOne);
  assert.equal(localizeMedia(project, two), destTwo);
  assert.equal(fs.readdirSync(path.join(project, 'Resources', 'CapcutctlMedia')).length, 2);

  fs.writeFileSync(two, 'CCCC');
  const replacement = localizeMedia(project, two);
  assert.notEqual(replacement, destTwo, 're-recording an already colliding source must preserve the imported take');
  assert.equal(fs.readFileSync(destTwo, 'utf8'), 'BBBB');
  assert.equal(fs.readFileSync(replacement, 'utf8'), 'CCCC');
  assert.equal(localizeMedia(project, two), replacement);
});

test('localize refuses a symlink destination and copies media linked from outside the project', () => {
  const f = fixture();
  const linkedSource = path.join(f.project, 'source-link.mp4');
  fs.symlinkSync(f.broll, linkedSource);
  assert.equal(isLocalMedia(f.project, linkedSource), false);
  const copied = localizeMedia(f.project, linkedSource);
  assert.equal(fs.lstatSync(copied).isSymbolicLink(), false);
  const candidate = localizeMedia(f.project, f.broll, undefined, { dryRun: true });
  fs.symlinkSync(f.broll, candidate);
  assert.throws(() => localizeMedia(f.project, f.broll), error => error.code === 'PROJECT_FILE_SCOPE');
});

test('adding a localized rl2 take copies its trace sidecar next to the draft, once', () => {
  const f = fixture();
  const take = path.join(f.temp, 'windows-2-20260829-195938');
  fs.mkdirSync(take);
  fs.writeFileSync(path.join(take, 'screen.mp4'), 'pixels');
  fs.writeFileSync(path.join(take, 'trace.ndjson'), '{"type":"click"}\n');
  fs.writeFileSync(path.join(take, 'session.json'), '{"schema":1}\n');
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  opClipAdd(doc, { ...addOp(f, { media: path.join(take, 'screen.mp4'), id: 'TAKE', track: 'take', at: 1, duration: 1, src: 0 }), localize: true },
    { projectDir: f.project });
  const rl2Root = path.join(f.project, '.capcutctl', 'rl2');
  const sidecars = fs.readdirSync(rl2Root);
  // One identity-keyed folder; no basename-only duplicate written first and retired after.
  assert.equal(sidecars.length, 1, JSON.stringify(sidecars));
  assert.match(sidecars[0], /^windows-2-20260829-195938__rl2-/);
  const dest = path.join(rl2Root, sidecars[0]);
  assert.equal(fs.existsSync(path.join(dest, 'trace.ndjson')), true);
  assert.equal(readJson(path.join(dest, 'session.json')).schema, 1);
  assert.equal(readJson(path.join(dest, 'take.json')).material_id,
    doc.tracks.flatMap(t => t.segments).find(s => s.id === 'TAKE').material_id);
});

test('localization and relink persist an atomic material-to-original map', () => {
  const f = fixture();
  const source = path.join(f.temp, 'Original Take', 'screen.mp4');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'original-source');
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const result = opReplaceMedia(doc, {
    selector: { id: 'SUBJECT' }, path: source, localize: true, mediaDuration: 60_000_000
  }, { projectDir: f.project });
  assert.equal(result.changed, 1);

  const material = doc.materials.videos.find(item => item.id === 'VIDEO');
  const mapFile = path.join(f.project, '.capcutctl', 'media-map.json');
  const map = readJson(mapFile);
  assert.equal(map.version, 1);
  assert.equal(map.materials.VIDEO.originalPath, fs.realpathSync(source));
  assert.equal(map.materials.VIDEO.localizedPath, fs.realpathSync(material.path));
  assert.equal(map.paths[fs.realpathSync(material.path)], fs.realpathSync(source));
  assert.equal(material.original_path, source);
  assert.match(material.source_take_id, /^rl2-/);
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(mapFile, 'utf8')));
  assert.equal(fs.readdirSync(path.join(f.project, '.capcutctl')).some(name => name.endsWith('.tmp')), false);
});

test('two localized RL2 takes with the same directory and file basenames keep distinct identities', () => {
  const f = fixture();
  const makeTake = name => {
    const dir = path.join(f.temp, name, 'take');
    fs.mkdirSync(dir, { recursive: true });
    const media = path.join(dir, 'screen.mp4');
    fs.writeFileSync(media, `${name}-pixels`);
    fs.writeFileSync(path.join(dir, 'trace.ndjson'), JSON.stringify({ type: 'click', host: 100 }) + '\n');
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ start_host: 90 }));
    return media;
  };
  const one = makeTake('first');
  const two = makeTake('second');
  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const first = opClipAdd(doc, { ...addOp(f, { media: one, id: 'TAKE-ONE', track: 'take-one', at: 1, duration: 1, src: 0 }), localize: true }, { projectDir: f.project });
  const second = opClipAdd(doc, { ...addOp(f, { media: two, id: 'TAKE-TWO', track: 'take-two', at: 3, duration: 1, src: 0 }), localize: true }, { projectDir: f.project });
  const segments = doc.tracks.flatMap(track => track.segments).filter(segment => ['TAKE-ONE', 'TAKE-TWO'].includes(segment.id));
  const materials = segments.map(segment => doc.materials.videos.find(item => item.id === segment.material_id));
  assert.equal(first.changed, 1);
  assert.equal(second.changed, 1);
  assert.equal(new Set(materials.map(item => item.source_take_id)).size, 2);
  assert.equal(new Set(materials.map(item => item.path)).size, 2);
  const rl2Root = path.join(f.project, '.capcutctl', 'rl2');
  const sidecars = fs.readdirSync(rl2Root).filter(name => fs.statSync(path.join(rl2Root, name)).isDirectory());
  assert.equal(sidecars.length, 2);
  for (const material of materials) {
    const matching = sidecars.filter(name => name.endsWith(material.source_take_id.slice(-12)));
    assert.equal(matching.length, 1, material.source_take_id);
    const session = readJson(path.join(rl2Root, matching[0], 'session.json'));
    assert.equal(session.capcutctl.source_take_id, material.source_take_id);
    assert.equal(session.capcutctl.material_id, material.id);
  }
});

test('polish leaves no overlapping segments on any lane, end to end', () => {
  // The seam woosh and the click that the same callout triggers used to share one track.
  const f = fixture();
  const plate = path.join(f.temp, 'rect-16-9-1080x608.gif');
  fs.writeFileSync(plate, 'plate-bytes');
  applySpec(f.project, { version: 1, operations: [
    { ...addOp(f, { at: 1, duration: 1.5, desc: 'screen a' }) },
    { ...addOp(f, { at: 3, duration: 1.5, src: 40, desc: 'screen b' }) },
    { ...addOp(f, { media: plate, at: 1.2, duration: 1, src: 0, track: 'callouts',
                    desc: 'callout', mediaDuration: 5_000_000 }) },
    { ...addOp(f, { media: plate, at: 3.2, duration: 1, src: 0, track: 'callouts',
                    desc: 'callout', mediaDuration: 5_000_000 }) },
    { op: 'polish' },
  ] }, { forceRunning: true });

  const report = doctor(f.project);
  assert.deepEqual(report.issues.filter(i => i.code === 'TRACK_OVERLAP').map(i => i.message), []);
  assert.equal(report.errors, 0, JSON.stringify(report.issues, null, 2));

  const doc = readJson(path.join(f.project, 'draft_info.json'));
  const clicks = doc.tracks.find(t => t.name === 'polish-callout');
  assert.ok(clicks && clicks.segments.length === 2, 'both callouts got a click');
  assert.ok(doc.tracks.find(t => t.name === 'polish-sfx').segments.length > 0, 'and the seams got wooshes');
});

// ---- speed and media writes reach every copy, and only this clip's copy --------------------

const speedDoc = speeds => ({
  duration: 20_000_000, fps: 30, canvas_config: { width: 1080, height: 1920 },
  materials: {
    videos: [{ id: 'V', type: 'video', path: '/media/v.mp4', duration: 60_000_000, width: 1080, height: 1920 }],
    speeds,
  },
  tracks: [{ id: 'T', type: 'video', flag: 2, name: 'broll', segments: ['a', 'b'].map((id, i) => ({
    id, material_id: 'V', extra_material_refs: id === 'a' || speeds.some(s => s.__shared) ? ['S1'] : [], speed: 1,
    source_timerange: { start: i * 10_000_000, duration: 4_000_000 },
    target_timerange: { start: i * 4_000_000, duration: 4_000_000 },
  })) },
  // The talking head: longer and gapless, so `broll` is not the principal track that trim
  // keeps at 1x.
  { id: 'F', type: 'video', flag: 2, name: 'face', segments: [{
    id: 'face', material_id: 'V', extra_material_refs: [], speed: 1,
    source_timerange: { start: 0, duration: 20_000_000 },
    target_timerange: { start: 0, duration: 20_000_000 },
  }] }],
});
const trim = seed => ({ op: 'clip.trim', selector: { id: 'a' }, src: [0, 8], __seed: seed });

test('trim writes every identical copy of a speed material, so no conflict is left behind', async () => {
  const { applyOperations, validateDocument } = await import('../src/core.mjs');
  const doc = speedDoc([{ id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null },
    { id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null }]);
  applyOperations(doc, [trim('SEED')], { group: 'root' });
  assert.deepEqual(doc.materials.speeds.map(s => [s.id, s.speed]), [['S1', 2], ['S1', 2]]);
  assert.ok(!validateDocument(doc, { checkFiles: false }).some(i => i.code === 'CONFLICTING_MATERIAL_ID'));
});

test('trim clones a speed shared with another clip; the sibling keeps its own speed', async () => {
  const { applyOperations, validateDocument } = await import('../src/core.mjs');
  const shared = () => speedDoc([{ id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null, __shared: true }]);
  const doc = shared();
  applyOperations(doc, [trim('SEED')], { group: 'root' });
  const [a, b] = doc.tracks[0].segments;
  assert.equal(b.extra_material_refs[0], 'S1');
  assert.notEqual(a.extra_material_refs[0], 'S1');
  const speedOf = id => doc.materials.speeds.find(s => s.id === id).speed;
  assert.equal(speedOf(a.extra_material_refs[0]), 2);
  assert.equal(speedOf('S1'), 1);
  assert.ok(!validateDocument(doc, { checkFiles: false }).some(i => i.code === 'SHARED_SEGMENT_EXTRA'));
  const again = shared();
  applyOperations(again, [trim('SEED')], { group: 'timeline:x' });
  assert.equal(again.tracks[0].segments[0].extra_material_refs[0], a.extra_material_refs[0], 'same seed, same clone id');
});

test('material.patch refuses a speed several clips share unless shared: true', async () => {
  const { applyOperations, CapcutError } = await import('../src/core.mjs');
  const doc = speedDoc([{ id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null, __shared: true }]);
  assert.throws(() => applyOperations(doc, [{ op: 'material.patch', selector: { id: 'S1' }, set: { speed: 3 } }], { group: 'root' }),
    error => error instanceof CapcutError && error.code === 'SHARED_MATERIAL');
  assert.equal(doc.materials.speeds[0].speed, 1);
  applyOperations(doc, [{ op: 'material.patch', selector: { id: 'S1' }, set: { speed: 3 }, shared: true }], { group: 'root' });
  assert.equal(doc.materials.speeds[0].speed, 3);
  // A video material shared by both clips is patched on purpose (stage, repair) and not refused.
  applyOperations(doc, [{ op: 'material.patch', selector: { id: 'V' }, set: { material_name: 'v' } }], { group: 'root' });
});

test('replace.media writes every identical copy of the video material; differing copies refuse', () => {
  const f = fixture();
  applySpec(f.project, { version: 1, operations: [addOp(f)] }, { forceRunning: true });
  const duplicate = mutate => {
    for (const dir of [f.project, f.timelineDir]) {
      const d = readJson(path.join(dir, 'draft_info.json'));
      const id = d.tracks.find(t => t.name === 'broll').segments[0].material_id;
      const copy = structuredClone(d.materials.videos.find(m => m.id === id));
      mutate(copy);
      d.materials.videos.push(copy);
      for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) fs.writeFileSync(path.join(dir, name), stableJson(d));
    }
  };
  duplicate(() => {});
  const seg = readJson(path.join(f.project, 'draft_info.json')).tracks.find(t => t.name === 'broll').segments[0];
  const other = path.join(f.temp, 'other.mp4');
  fs.writeFileSync(other, 'other');
  applySpec(f.project, { version: 1, operations: [{
    op: 'replace.media', selector: { id: seg.id }, path: other, width: 1080, height: 1920, mediaDuration: 20_000_000,
  }] }, { forceRunning: true });
  const copies = readJson(path.join(f.project, 'draft_info.json')).materials.videos.filter(m => m.id === seg.material_id);
  assert.equal(copies.length, 2);
  assert.deepEqual(copies.map(m => m.path), [other, other]);
  assert.equal(doctor(f.project).errors, 0);

  duplicate(copy => { copy.duration = 1_000_000; });
  assert.throws(() => applySpec(f.project, { version: 1, operations: [{
    op: 'replace.media', selector: { id: seg.id }, path: other, width: 1080, height: 1920, mediaDuration: 20_000_000,
  }] }, { forceRunning: true }), error => error.code === 'CONFLICTING_MATERIAL_ID' && /capcutctl sync/.test(error.message));
});

test('pace setSpeed on a shared speed material leaves the sibling clip at 1x', async () => {
  const { setSpeed } = await import('../src/pace.mjs');
  const doc = speedDoc([{ id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null, __shared: true }]);
  const [a, b] = doc.tracks[0].segments;
  setSpeed(doc, a, 2);
  assert.equal(b.extra_material_refs[0], 'S1');
  assert.equal(doc.materials.speeds.find(s => s.id === 'S1').speed, 1);
  assert.equal(doc.materials.speeds.find(s => s.id === a.extra_material_refs[0]).speed, 2);
  const twin = speedDoc([{ id: 'S1', type: 'speed', speed: 1, mode: 0, curve_speed: null, __shared: true }]);
  setSpeed(twin, twin.tracks[0].segments[0], 2);
  assert.equal(twin.tracks[0].segments[0].extra_material_refs[0], a.extra_material_refs[0], 'both mirrors mint the same clone');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BUNDLED_ASSET_DIR, applySpec, readJson, stableJson, validateDocument } from '../src/core.mjs';
import { opScaleKeyframe } from '../src/add.mjs';
import { buildScreenLayoutSpec } from '../src/cli.mjs';
import { blankMoments, gateReport } from '../src/gate.mjs';
import {
  brollFocus,
  buildLayoutSpec,
  describeScenes,
  findCircleScenes,
  isScreenRecordingSegment,
  opLayoutApply,
  opLayoutBroll,
  opLayoutScreen,
  plateStatus,
  presets,
  screenFrameClip
} from '../src/layouts.mjs';

/** A two-document project with one plain full-frame subject segment. */
// The clear room plate the layouts put behind a circle or screen card (never a blur).
import { execFileSync } from 'node:child_process';
import { loadProfile } from '../src/profile.mjs';
import { LEDGER_RELATIVE, metaRecord } from '../src/repair.mjs';
import { blurredBackgrounds } from '../src/house-rules.mjs';
import { tmpDir } from './helpers/tmp.mjs';
function withPlate(fn, { plate = true } = {}) {
  const dir = tmpDir('capcutctl-plate-');
  const before = process.env.CAPCUTCTL_PRESET_DIR;
  const file = path.join(dir, 'room.png');
  // format=rgb24 in the graph: a yuv420p lavfi source rounds the odd 167 down to 166 (ffmpeg 6.x)
  if (plate) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x806040:s=94x167,format=rgb24', '-frames:v', '1', file]);
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(plate ? { brand: { background: { plate: file } } } : {}));
  process.env.CAPCUTCTL_PRESET_DIR = dir;
  loadProfile({ refresh: true });
  try { return fn(file); } finally {
    if (before == null) delete process.env.CAPCUTCTL_PRESET_DIR; else process.env.CAPCUTCTL_PRESET_DIR = before;
    loadProfile({ refresh: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const assertClearPlate = (doc, plate) => {
  const material = doc.materials.videos.find(m => m.id === plate.material_id);
  assert.equal(material.type, 'photo', 'the background is the room photo, not the talking head');
  assert.match(path.basename(material.path), /room\.png$/, 'the profile plate, localized into the project');
  assert.equal(plate.clip.alpha, 1);
  assert.deepEqual(plate.extra_material_refs, [], 'no Blur effect');
  assert.ok(!(doc.materials.video_effects || []).some(e => e.name === 'Blur'), 'no Blur effect anywhere');
  // cover-fit on the canvas: the larger fit over the smaller (CapCut's scale 1 is the smaller fit)
  const W = doc.canvas_config?.width || 1080, H = doc.canvas_config?.height || 1920;
  const fits = [W / 94, H / 167];
  assert.ok(Math.abs(plate.clip.scale.x - Math.max(...fits) / Math.min(...fits)) < 1e-9);
  assert.ok(plate.clip.scale.x >= 1);
};

function fixture() {
  const temp = tmpDir('capcutctl-layout-');
  const project = path.join(temp, 'Layout Project');
  const timelineId = 'TIMELINE-ONE';
  const media = path.join(temp, 'face.mp4');
  fs.writeFileSync(media, 'media');
  // the layout assets must resolve; drop them where resolveAsset looks first
  const assets = path.join(project, 'Resources');
  fs.mkdirSync(assets, { recursive: true });
  for (const name of ['suheilai-rect-indigo-1080x1920 (2).png', 'suheilai-circle-white-1080x1920.png']) {
    fs.writeFileSync(path.join(assets, name), 'png');
  }
  // Preset mask/effect paths point at the current user's CapCut cache. Tests must
  // validate the material wiring without those machine-local downloads present.
  let resourceIndex = 0;
  const localizeMissingResources = value => {
    if (Array.isArray(value)) return value.forEach(localizeMissingResources);
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'path' && typeof child === 'string' && child && !fs.existsSync(child)) {
        const fixturePath = path.join(assets, `preset-resource-${resourceIndex++}`);
        fs.writeFileSync(fixturePath, 'fixture');
        value[key] = fixturePath;
      } else {
        localizeMissingResources(child);
      }
    }
  };
  localizeMissingResources(presets());
  const doc = {
    id: timelineId, name: 'Layout Project', duration: 10_000_000, fps: 30,
    canvas_config: { ratio: '9:16', width: 1080, height: 1920, background: null },
    materials: {
      videos: [{ id: 'VIDEO', type: 'video', path: media, duration: 10_000_000, width: 1440, height: 2560 }],
      common_mask: [], video_effects: [], speeds: []
    },
    tracks: [
      { id: 'T0', type: 'video', flag: 0, attribute: 0, segments: [] },
      {
        id: 'T1', type: 'video', flag: 2, attribute: 0,
        segments: [{
          id: 'SUBJECT', material_id: 'VIDEO', extra_material_refs: [],
          enable_video_mask: false, speed: 1, volume: 1, render_index: 2, track_render_index: 1,
          desc: 'usage-10pct',
          source_timerange: { start: 2_000_000, duration: 5_000_000 },
          target_timerange: { start: 0, duration: 5_000_000 },
          clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 }
        }]
      }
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
  return { temp, project, timelineDir: path.join(project, 'Timelines', timelineId) };
}

const activeDoc = f => readJson(path.join(f.timelineDir, 'draft_info.json'));
const rootDoc = f => readJson(path.join(f.project, 'draft_info.json'));
const subjectOf = doc => doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT');
const writeDoc = (dir, doc) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const file of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) {
    fs.writeFileSync(path.join(dir, file), stableJson(doc));
  }
};

function addScreenRecording(f) {
  const screen = path.join(f.temp, 'Windows Take', 'screen.mp4');
  fs.mkdirSync(path.dirname(screen), { recursive: true });
  fs.writeFileSync(screen, 'screen-bytes');
  const recording = {
    id: 'RECORDING', material_id: 'SCREEN', extra_material_refs: [],
    enable_video_mask: false, speed: 1, volume: 0, render_index: 3, track_render_index: 2,
    desc: 'raw window capture',
    source_timerange: { start: 0, duration: 5_000_000 },
    target_timerange: { start: 0, duration: 5_000_000 },
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 }
  };
  const mutate = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    doc.materials.videos.push({
      id: 'SCREEN', type: 'video', path: screen, duration: 20_000_000,
      width: 720, height: 1050
    });
    doc.tracks.push({ id: 'T2', type: 'video', flag: 2, attribute: 0, name: 'screen-source', segments: [structuredClone(recording)] });
    writeDoc(dir, doc);
  };
  mutate(f.project);
  mutate(f.timelineDir);
  return { screen, recording };
}

function addSequentialScreenRecordings(f, count = 12) {
  const doc = activeDoc(f);
  const principal = subjectOf(doc);
  const track = doc.tracks.find(item => item.name === 'screen-source');
  const total = count * 5_000_000;
  principal.target_timerange = { start: 0, duration: total };
  principal.source_timerange = { start: 2_000_000, duration: total };
  doc.materials.videos.find(item => item.id === 'VIDEO').duration = total;
  doc.materials.videos.find(item => item.id === 'SCREEN').duration = total;
  for (let index = 1; index < count; index++) {
    const recording = structuredClone(track.segments[0]);
    recording.id = `RECORDING-${index}`;
    recording.target_timerange = { start: index * 5_000_000, duration: 5_000_000 };
    recording.source_timerange = { start: index * 5_000_000, duration: 5_000_000 };
    recording.screen_recording_id = undefined;
    track.segments.push(recording);
  }
  track.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  doc.duration = total;
  return doc;
}

const screenHelperTracks = doc => doc.tracks.filter(track =>
  /^layout-screen-(background|frame|pip|pip-ring)(?:--.+)?$/.test(track.name || ''));
const screenLayers = doc => doc.tracks.flatMap(track => track.segments || [])
  .filter(segment => ['layout:screen-frame', 'layout:screen-pip', 'layout:screen-pip-ring', 'layout:screen-blur']
    .includes(segment.desc));

function addLandscapeBroll(doc) {
  const file = path.join(os.tmpdir(), `capcutctl-landscape-${process.pid}.mp4`);
  fs.writeFileSync(file, 'landscape');
  doc.materials.videos.push({ id: 'LANDSCAPE', type: 'video', path: file, duration: 10_000_000, width: 1920, height: 1080 });
  doc.tracks[1].segments.push({
    id: 'LANDSCAPE-SEGMENT', material_id: 'LANDSCAPE', extra_material_refs: [],
    enable_video_mask: false, speed: 1, volume: 0, render_index: 4, track_render_index: 1,
    desc: 'landscape window', source_timerange: { start: 0, duration: 5_000_000 },
    target_timerange: { start: 5_000_000, duration: 5_000_000 },
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 }
  });
  return file;
}

test('split-screen writes the exact measured geometry and a seam bar', () => {
  const f = fixture();
  const spec = buildLayoutSpec(f.project, 'split-screen', { segments: ['SUBJECT'] });
  applySpec(f.project, spec, { forceRunning: true });

  const want = presets().layouts['split-screen'];
  for (const doc of [activeDoc(f), rootDoc(f)]) {
    const subject = subjectOf(doc);
    assert.deepEqual(subject.clip.scale, want.subject.clip.scale);
    assert.equal(subject.clip.transform.y, -0.1625);
    assert.equal(subject.enable_video_mask, true);
    const mask = doc.materials.common_mask.find(m => subject.extra_material_refs.includes(m.id));
    assert.equal(mask.resource_type, 'line');
    assert.equal(mask.config.centerY, 0.5166666666666667);
    assert.equal(mask.config.rotation, 180);

    const bar = doc.tracks.flatMap(t => t.segments).find(s => s.desc === 'layout:seam-bar');
    assert.ok(bar, 'seam bar segment exists');
    assert.deepEqual(bar.target_timerange, subject.target_timerange);
    assert.equal(bar.clip.scale.x, 1.8272246516061672);
    assert.equal(bar.clip.transform.y, -0.359375);
    // The bar is an outlined box: its top edge is the seam, its bottom edge must stay off the canvas.
    const half = 579.5 * bar.clip.scale.y / 0.7521039538453399, centre = 960 - 960 * bar.clip.transform.y;
    assert.ok(Math.abs(centre - half - 640) < 1, 'top edge on the seam');
    assert.ok(centre + half > 1950, 'bottom edge below the canvas');
  }
});

test('generated ids are identical in root and active timeline', () => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  const ids = doc => doc.tracks.flatMap(t => t.segments).map(s => s.id).sort()
    .concat(doc.materials.common_mask.map(m => m.id).sort());
  assert.deepEqual(ids(rootDoc(f)), ids(activeDoc(f)),
    'root and timeline must mint the same ids or the documents drift apart');
});

test('circle attaches the ring and is idempotent when re-run', () => {
  const f = fixture();
  const spec = buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] });
  applySpec(f.project, spec, { forceRunning: true });
  const first = activeDoc(f);
  const rings = d => d.tracks.flatMap(t => t.segments).filter(s => s.desc === 'layout:white-ring');
  assert.equal(rings(first).length, 1);
  assert.equal(subjectOf(first).clip.transform.x, -0.5559524128804151);

  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  assert.equal(rings(activeDoc(f)).length, 1, 're-running must replace the ring, not duplicate it');
});

test('switching split-screen to circle removes the seam bar', () => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'split-screen', { segments: ['SUBJECT'] }), { forceRunning: true });
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  const segs = activeDoc(f).tracks.flatMap(t => t.segments || []);
  assert.equal(segs.filter(s => s.desc === 'layout:seam-bar').length, 0);
  assert.equal(segs.filter(s => s.desc === 'layout:white-ring').length, 1);
});

test('the pictures of a layout are copies in the project, found again by a rerun', () => {
  const f = fixture(), media = path.join(f.project, 'Resources', 'CapcutctlMedia');
  for (const name of fs.readdirSync(path.join(f.project, 'Resources')).filter(name => name.startsWith('suheilai-'))) fs.rmSync(path.join(f.project, 'Resources', name));
  const run = (name, options = {}) => applySpec(f.project, buildLayoutSpec(f.project, name, { segments: ['SUBJECT'] }), { forceRunning: true, ...options });
  const plates = doc => doc.materials.videos.filter(m => /suheilai/.test(m.path));
  run('split-screen', { dryRun: true });
  assert.ok(!fs.existsSync(media), 'a dry run copies nothing');
  run('split-screen');
  const [bar] = plates(activeDoc(f));
  assert.equal(path.dirname(bar.path), media);
  assert.deepEqual(fs.readFileSync(bar.path), fs.readFileSync(path.join(BUNDLED_ASSET_DIR, presets().layouts['split-screen'].overlay.asset)));
  run('circle');
  assert.ok(findCircleScenes(activeDoc(f)).length === 1 && plates(activeDoc(f)).every(m => path.dirname(m.path) === media));
  // The copy has another name than the picture: a rerun still finds it, whoever renamed the clip.
  for (const dir of [f.project, f.timelineDir]) {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    for (const s of doc.tracks.flatMap(t => t.segments || [])) if (s.desc === 'layout:white-ring') delete s.desc;
    writeDoc(dir, doc);
  }
  assert.equal(findCircleScenes(activeDoc(f)).length, 1);
  run('circle');
  const doc = activeDoc(f), rings = plates(doc).filter(m => /circle-white/.test(m.path)).map(m => m.id);
  assert.equal(rings.length, 1);
  assert.equal(doc.tracks.flatMap(t => t.segments || []).filter(s => s.material_id === rings[0]).length, 1);
});

test('a seam bar with a new colour is found again too, although CapCut drops its mark', () => {
  const f = fixture(), own = path.join(path.dirname(f.project), 'my-assets'), name = presets().layouts['split-screen'].overlay.asset;
  fs.mkdirSync(own);
  const run = layout => applySpec(f.project, buildLayoutSpec(f.project, layout, { segments: ['SUBJECT'] }), { forceRunning: true });
  const bars = () => {
    const doc = activeDoc(f), files = new Map(doc.materials.videos.filter(m => /rect-indigo/.test(m.path)).map(m => [m.id, path.basename(m.path)]));
    return doc.tracks.flatMap(t => t.segments || []).filter(s => files.has(s.material_id)).map(s => files.get(s.material_id));
  };
  // As CapCut saves: no marks, and no picture that nothing shows.
  const save = () => [f.project, f.timelineDir].forEach(dir => {
    const doc = readJson(path.join(dir, 'draft_info.json')), segments = doc.tracks.flatMap(t => t.segments || []);
    segments.forEach(s => { if (/^layout:/.test(s.desc)) delete s.desc; });
    doc.materials.videos = doc.materials.videos.filter(m => segments.some(s => s.material_id === m.id));
    writeDoc(dir, doc);
  });
  const before = process.env.CAPCUTCTL_ASSET_DIR;
  process.env.CAPCUTCTL_ASSET_DIR = own;
  try {
    fs.rmSync(path.join(f.project, 'Resources', name));
    for (const colour of ['blue', 'green', 'red']) {
      run('full-face');
      save();
      fs.writeFileSync(path.join(own, name), colour);
      run('split-screen');
      const [first, ...others] = bars();
      assert.deepEqual(others, []);
      assert.equal(fs.readFileSync(path.join(f.project, 'Resources', 'CapcutctlMedia', first), 'utf8'), colour);
      save();
      run('split-screen');
      assert.deepEqual(bars(), [first], colour);
    }
  } finally {
    if (before == null) delete process.env.CAPCUTCTL_ASSET_DIR;
    else process.env.CAPCUTCTL_ASSET_DIR = before;
  }
});

test('layout auto is a no-op (not an error) when every clip already matches', () => {
  const f = fixture();
  const spec = buildLayoutSpec(f.project, 'auto', {});
  assert.equal(spec.operations.length, 0);
});

test('background finds circle scenes and lands the clear room plate (never a blur) below the subject', () => withPlate(() => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  assert.equal(findCircleScenes(activeDoc(f)).length, 1);

  applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  const doc = activeDoc(f);
  const bgIndex = doc.tracks.findIndex(t => t.segments?.some(s => s.desc === 'layout:background-blur'));
  const subjIndex = doc.tracks.findIndex(t => t.segments?.some(s => s.id === 'SUBJECT'));
  assert.ok(bgIndex >= 0 && bgIndex < subjIndex, `blur track ${bgIndex} must render behind subject track ${subjIndex}`);

  const plate = doc.tracks[bgIndex].segments[0];
  assertClearPlate(doc, plate);
  // track_render_index must keep mirroring track position after the insert
  doc.tracks.forEach((t, i) => (t.segments || []).forEach(s => assert.equal(s.track_render_index, i)));
}));

test('with no room plate in the profile, background adds nothing — never a blurred face', () => withPlate(() => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  applySpec(f.project, { version: 1, operations: [{ op: 'layout.background' }] }, { forceRunning: true });
  const doc = activeDoc(f);
  assert.ok(!doc.tracks.some(t => t.segments?.some(s => s.desc === 'layout:background-blur')));
  assert.ok(!(doc.materials.video_effects || []).some(e => e.name === 'Blur'));
}, { plate: false }));

test('background deletes a blurred face copy someone else added and lands the clear plate in its slot', () => withPlate(() => {
  const f = fixture();
  // What an old layout, Codex or a hand edit leaves: the face again, under it, with CapCut's Blur.
  const mutate = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    const subject = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT');
    (doc.materials.video_effects ||= []).push({ id: 'HAND-BLUR', name: 'Blur', type: 'video_effect', effect_id: '7399464929830423813' });
    doc.tracks.splice(1, 0, { id: 'T-BLUR', type: 'video', flag: 2, attribute: 0, name: '',
      segments: [{ ...structuredClone(subject), id: 'HAND-COPY', desc: 'whatever', extra_material_refs: ['HAND-BLUR'] }] });
    writeDoc(dir, doc);
  };
  mutate(f.project); mutate(f.timelineDir);
  assert.deepEqual(blurredBackgrounds(activeDoc(f)).map(b => [b.kind, b.id]), [['face-copy', 'HAND-COPY']]);

  applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  const doc = activeDoc(f);
  assert.deepEqual(blurredBackgrounds(doc), []);
  const plate = doc.tracks.find(t => t.id === 'T-BLUR').segments[0];
  assertClearPlate(doc, plate);
  assert.deepEqual(plate.target_timerange, subjectOf(doc).target_timerange);
}));

test('a blur cut from a since-swapped face becomes the plate; a blurred B-roll clip only loses its Blur', () => withPlate(() => {
  const f = fixture();
  const mutate = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    const subject = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT');
    doc.materials.videos.push({ id: 'RAW-FACE', type: 'video', path: path.join(f.temp, 'face.mp4'), duration: 20_000_000, width: 1080, height: 1920 },
      { id: 'BROLL', type: 'video', path: path.join(f.temp, 'face.mp4'), duration: 20_000_000, width: 1080, height: 1920 });
    (doc.materials.video_effects ||= []).push({ id: 'B1', name: 'Blur', type: 'video_effect' }, { id: 'B2', name: 'Blur', type: 'video_effect' });
    doc.tracks.splice(1, 0, { id: 'T-OLD', type: 'video', flag: 2, attribute: 0, name: '', segments: [
      { ...structuredClone(subject), id: 'OLD-PLATE', material_id: 'RAW-FACE', desc: 'layout:screen-blur', extra_material_refs: ['B1'] }] },
    { id: 'T-BROLL', type: 'video', flag: 2, attribute: 0, name: '', segments: [
      { ...structuredClone(subject), id: 'BLURRY-BROLL', material_id: 'BROLL', desc: 'shot', extra_material_refs: ['B2'] }] });
    writeDoc(dir, doc);
  };
  mutate(f.project); mutate(f.timelineDir);
  assert.deepEqual(blurredBackgrounds(activeDoc(f)).map(b => [b.kind, b.id]).sort(),
    [['blurred-video', 'BLURRY-BROLL'], ['face-copy', 'OLD-PLATE']]);
  applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  const doc = activeDoc(f);
  assert.deepEqual(blurredBackgrounds(doc), []);
  assertClearPlate(doc, doc.tracks.find(t => t.id === 'T-OLD').segments[0]);
  const broll = doc.tracks.find(t => t.id === 'T-BROLL').segments[0];
  assert.equal(broll.material_id, 'BROLL'); assert.deepEqual(broll.extra_material_refs, []);
}));

test('background is a no-op when no circle scene has a ring', () => withPlate(() => {
  const f = fixture();
  const result = applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  const op = result.result[0].operations[0];
  assert.equal(op.changed, 0);
  assert.match(op.note, /no circle scenes/);
}));

test('scenes always lists desc, media basename and source window', () => {
  const f = fixture();
  const row = describeScenes(f.project).find(r => r.id === 'SUBJECT');
  assert.equal(row.desc, 'usage-10pct');
  assert.equal(row.media, 'face.mp4');
  assert.deepEqual(row.source, [2, 7]);
});

test('scenes reports style and ignores disabled masks', () => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'split-screen', { segments: ['SUBJECT'] }), { forceRunning: true });
  assert.equal(describeScenes(f.project).find(r => r.id === 'SUBJECT').style, 'split-screen');

  applySpec(f.project, { version: 1, name: 'off', operations: [{ op: 'segment.patch', selector: { id: 'SUBJECT' }, set: { enable_video_mask: false } }] }, { forceRunning: true });
  assert.equal(describeScenes(f.project).find(r => r.id === 'SUBJECT').style, 'plain',
    'a disabled mask is a leftover, not a style');
});

test('an unknown layout name fails loudly', () => {
  const f = fixture();
  assert.throws(() => buildLayoutSpec(f.project, 'diagonal', { segments: ['SUBJECT'] }), /Unknown layout/);
});

test('screenRecording geometry is locked for rl2 720x1050', () => {
  const g = presets().screenRecording;
  assert.equal(g.source.width, 720);
  assert.equal(g.source.height, 1050);
  assert.equal(g.recording.clip.scale.x, 0.8);
  assert.equal(g.recording.clip.scale.y, 0.8);
  assert.equal(g.frame.clip.scale.x, 1.05);
  assert.equal(g.frame.clip.scale.y, 0.7835820895522388);
  assert.equal(g.frame.uniform_scale.on, false);
  assert.equal(g.pixelGeometry.screen.width, 864);
  assert.equal(g.pixelGeometry.screen.height, 1260);
});

test('circle pip is the lifted rl2 pair, not the old 0.644/0.633', () => {
  const c = presets().layouts.circle;
  assert.equal(c.subject.clip.transform.y, 0.6692708333333334);
  assert.equal(c.overlay.clip.transform.y, 0.6640625);
});

test('scenes resolves a localized media path through its durable original-source map', () => {
  const f = fixture();
  const original = path.join(f.temp, 'Original Take', 'screen.mp4');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, 'original-screen-bytes');
  const cache = path.join(path.dirname(original), '.video-index');
  fs.mkdirSync(cache, { recursive: true });
  const transcript = path.join(cache, 'screen.whisper-test.json');
  fs.writeFileSync(transcript, JSON.stringify({ segments: [
    { start: 2, end: 4, text: 'read the original source' }
  ] }));

  const localized = path.join(f.project, 'Resources', 'CapcutctlMedia', 'Original-Take__screen.mp4');
  fs.mkdirSync(path.dirname(localized), { recursive: true });
  fs.writeFileSync(localized, 'original-screen-bytes');
  const doc = activeDoc(f);
  const material = doc.materials.videos.find(m => m.id === 'VIDEO');
  material.path = localized;
  fs.mkdirSync(path.join(f.project, '.capcutctl'), { recursive: true });
  fs.writeFileSync(path.join(f.project, '.capcutctl', 'media-map.json'), stableJson({ [localized]: original }));
  writeDoc(f.timelineDir, doc);

  const row = describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(row.says, 'read the original source');
  assert.equal(row.transcriptStatus, 'resolved');
  assert.equal(row.transcriptSource, original);
  assert.equal(row.transcriptPath, transcript);

  // One Whisper segment often holds a false start and its retake. The clip plays 2 to 7 s: the first "It read"
  // is not in it. Whisper starts "It" too early, and gives the last word of the clip to the next clip as well.
  const words = [['It', 0.5, 0.7], ['read.', 0.7, 1.4], ['It', 1.4, 2.3], ['read', 2.3, 3], ['this.', 3, 6.8], ['Then', 6.8, 7.4]];
  fs.writeFileSync(transcript, JSON.stringify({ segments: [
    { start: 0.5, end: 7.4, text: ' It read. It read this. Then', words: words.map(([word, start, end]) => ({ word: ` ${word}`, start, end })) }
  ] }));
  assert.equal(describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT').says, 'It read this.');
});

test('scenes finds a transcript cache next to the source without relying on Downloads', () => {
  const f = fixture();
  const original = path.join(f.temp, 'Elsewhere', 'talking-head.mp4');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, 'talking-head');
  const cache = path.join(path.dirname(original), '.video-index');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'talking-head.whisper-local.json'), JSON.stringify({ segments: [
    { start: 1, end: 4, text: 'cache beside source' }
  ] }));

  const doc = activeDoc(f);
  const material = doc.materials.videos.find(m => m.id === 'VIDEO');
  material.path = path.join(f.project, 'Resources', 'CapcutctlMedia', 'Elsewhere__talking-head.mp4');
  material.originalPath = original;
  writeDoc(f.timelineDir, doc);

  const row = describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(row.says, 'cache beside source');
  assert.equal(row.transcriptStatus, 'resolved');
});

test('scenes reports missing and invalid transcript resolution instead of a silent empty says value', () => {
  const missing = fixture();
  const missingRow = describeScenes(missing.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(missingRow.says, null);
  assert.equal(missingRow.transcriptStatus, 'missing');
  assert.match(missingRow.transcriptNote, /No transcript cache found/);
  assert.equal(missingRow.note, missingRow.transcriptNote);

  const invalid = fixture();
  const source = path.join(invalid.temp, 'invalid-source.mp4');
  fs.writeFileSync(source, 'invalid-source');
  const cache = path.join(path.dirname(source), '.video-index');
  fs.mkdirSync(cache, { recursive: true });
  const cacheFile = path.join(cache, 'invalid-source.whisper-bad.json');
  fs.writeFileSync(cacheFile, '{not json');
  const doc = activeDoc(invalid);
  doc.materials.videos.find(m => m.id === 'VIDEO').original_path = source;
  writeDoc(invalid.timelineDir, doc);

  const invalidRow = describeScenes(invalid.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(invalidRow.says, null);
  assert.equal(invalidRow.transcriptStatus, 'invalid');
  assert.match(invalidRow.transcriptNote, /could not be read/);
  assert.equal(invalidRow.transcriptPath, cacheFile);
});

test('scenes reports an explicitly empty transcript cache', () => {
  const f = fixture();
  const source = path.join(f.temp, 'empty-source.mp4');
  fs.writeFileSync(source, 'empty-source');
  const cache = path.join(path.dirname(source), '.video-index');
  fs.mkdirSync(cache, { recursive: true });
  const cacheFile = path.join(cache, 'empty-source.whisper-empty.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ segments: [] }));
  const doc = activeDoc(f);
  doc.materials.videos.find(m => m.id === 'VIDEO').original_source = source;
  writeDoc(f.timelineDir, doc);

  const row = describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(row.says, null);
  assert.equal(row.transcriptStatus, 'empty');
  assert.match(row.transcriptNote, /contains no usable segments/);
});

test('layout broll refuses an unframed landscape/window capture and names layout screen', () => {
  const f = fixture();
  const doc = activeDoc(f);
  addLandscapeBroll(doc);
  assert.throws(
    () => opLayoutBroll(doc, { selector: { id: 'LANDSCAPE-SEGMENT' }, row: 540 }),
    // landscape → the native crop with the scale that fills the half; portrait windows → layout screen
    error => error.code === 'BROLL_NEEDS_SCREEN_LAYOUT' && /--scale 1\.05/.test(error.message)
      && /portrait window capture: use layout screen/.test(error.message)
  );
});

test('layout broll accepts an explicit crop scale for a landscape capture', () => {
  const f = fixture();
  const doc = activeDoc(f);
  addLandscapeBroll(doc);
  const result = opLayoutBroll(doc, {
    selector: { id: 'LANDSCAPE-SEGMENT' }, row: 540, scale: 2, __seed: 'BROLL-SEED'
  });
  const segment = doc.tracks.flatMap(track => track.segments).find(s => s.id === 'LANDSCAPE-SEGMENT');
  assert.equal(result.changed, 1);
  assert.equal(segment.clip.scale.x, 2);
  assert.equal(segment.enable_video_mask, true);
});

test('layout broll keeps the measured portrait window path available without explicit framing', () => {
  const focus = brollFocus({ sourceWidth: 720, sourceHeight: 1050, row: 525 });
  assert.equal(focus.scale, 1);
  assert.equal(focus.clamped, false);
});

test('layout screen applies recording, indigo frame, circle pip, ring and the clear room plate as deterministic layers', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const operation = {
    op: 'layout.screen', __seed: 'SCREEN-SEED', selector: { id: 'RECORDING' },
    pipSelector: { id: 'SUBJECT' }
  };
  const root = rootDoc(f);
  const active = activeDoc(f);
  const rootResult = opLayoutScreen(root, operation, { projectDir: f.project });
  const activeResult = opLayoutScreen(active, operation, { projectDir: f.project });
  assert.deepEqual(activeResult, rootResult, 'the same seed and source structure must produce the same result');
  assert.equal(activeResult.changed, 1);
  assert.equal(activeResult.operation, 'layout.screen');

  const screen = presets().screenRecording;
  const circle = presets().layouts.circle;
  const recording = active.tracks.flatMap(track => track.segments).find(s => s.id === 'RECORDING');
  assert.deepEqual(recording.clip, screen.recording.clip);
  assert.deepEqual(recording.uniform_scale, screen.recording.uniform_scale);
  assert.equal(recording.desc, 'layout:screen-recording');

  const segmentWith = desc => active.tracks.flatMap(track => track.segments).find(s => s.desc === desc);
  const frame = segmentWith('layout:screen-frame');
  const pip = segmentWith('layout:screen-pip');
  const ring = segmentWith('layout:screen-pip-ring');
  const blur = segmentWith('layout:screen-blur');
  assert.ok(frame && pip && ring && blur, 'all screen layers must be present');
  assert.deepEqual(frame.clip, screen.frame.clip);
  assert.deepEqual(frame.uniform_scale, screen.frame.uniform_scale);
  assert.deepEqual(frame.target_timerange, recording.target_timerange);
  assert.deepEqual(pip.clip, circle.subject.clip);
  assert.equal(pip.volume, 0);
  assert.deepEqual(ring.clip, circle.overlay.clip);
  assertClearPlate(active, blur);
  assert.deepEqual(blur.target_timerange, recording.target_timerange);
  assert.equal(subjectOf(active).volume, 1, 'screen layout does not mute the talking head');
  assert.equal(subjectOf(active).clip.alpha, 0, 'the covered principal visual is hidden');
  const pipMask = active.materials.common_mask.find(m => pip.extra_material_refs.includes(m.id));
  const ringMask = active.materials.common_mask.find(m => ring.extra_material_refs.includes(m.id));
  assert.equal(pipMask.resource_type, 'circle');
  assert.equal(ringMask.resource_type, 'circle');

  const tracks = activeResult.layers[0].tracks;
  assert.ok(tracks.background < tracks.recording);
  assert.ok(tracks.recording < tracks.frame);
  assert.ok(tracks.frame < tracks.pip);
  assert.ok(tracks.pip < tracks.ring);

  const ids = doc => doc.tracks.flatMap(track => track.segments).map(s => s.id).sort()
    .concat(doc.materials.common_mask.map(m => m.id).sort())
    .concat(doc.materials.video_effects.map(m => m.id).sort());
  assert.deepEqual(ids(root), ids(active), 'root and active documents must receive identical layer ids');
}));

test('layout screen source-times the pip and lays the clear room plate across A-roll seams, preserving voice and native edits', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  const principal = subjectOf(doc);
  doc.materials.common_mask.push({ id: 'NATIVE-MASK', resource_type: 'line', config: { centerY: 0.4 } });
  doc.materials.transitions = [{ id: 'NATIVE-TRANSITION', type: 'transition', duration: 200000 }];
  principal.extra_material_refs = ['NATIVE-MASK', 'NATIVE-TRANSITION'];
  principal.keyframe_refs = ['NATIVE-REF'];
  principal.common_keyframes = [
    { property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 2_000_000, values: [0.1] }] },
    { property_type: 'KFTypeAlpha', keyframe_list: [{ time_offset: 2_000_000, values: [1] }] }
  ];
  principal.target_timerange = { start: 0, duration: 2_500_000 };
  principal.source_timerange = { start: 2_000_000, duration: 2_500_000 };
  const second = structuredClone(principal);
  second.id = 'SUBJECT-2';
  // Each A-roll clip owns its mask and its end transition, as CapCut writes them.
  doc.materials.common_mask.push({ id: 'NATIVE-MASK-2', resource_type: 'line', config: { centerY: 0.4 } });
  doc.materials.transitions.push({ id: 'NATIVE-TRANSITION-2', type: 'transition', duration: 200000 });
  second.extra_material_refs = ['NATIVE-MASK-2', 'NATIVE-TRANSITION-2'];
  second.target_timerange = { start: 2_500_000, duration: 2_500_000 };
  second.source_timerange = { start: 4_500_000, duration: 2_500_000 };
  doc.tracks.find(track => track.id === 'T1').segments.push(second);
  const recording = doc.tracks.find(track => track.name === 'screen-source').segments[0];
  recording.target_timerange = { start: 1_000_000, duration: 3_000_000 };
  recording.source_timerange = { start: 0, duration: 3_000_000 };

  opLayoutScreen(doc, {
    selector: { id: recording.id }, pipSelector: { id: principal.id }, __seed: 'SEAM-SOURCE'
  });

  const pips = screenLayers(doc).filter(segment => segment.desc === 'layout:screen-pip');
  for (const pip of pips) {
    assert.equal(pip.extra_material_refs.includes('NATIVE-TRANSITION'), false,
      'a partial picture-in-picture track must not inherit principal transitions');
    assert.equal(pip.common_keyframes.some(group => group.property_type === 'KFTypePositionX'), false,
      'absolute source position must not override circle framing');
    assert.ok(pip.common_keyframes.some(group => group.property_type === 'KFTypeAlpha'), 'retain non-camera animation');
  }
  const blurs = screenLayers(doc).filter(segment => segment.desc === 'layout:screen-blur');
  assert.deepEqual(pips.map(segment => [segment.target_timerange.start, segment.target_timerange.duration]), [
    [1_000_000, 1_500_000], [2_500_000, 1_500_000]
  ]);
  assert.deepEqual(pips.map(segment => [segment.source_timerange.start, segment.source_timerange.duration]), [
    [3_000_000, 1_500_000], [4_500_000, 1_500_000]
  ]);
  assert.deepEqual(blurs.map(segment => [segment.target_timerange.start, segment.target_timerange.duration]), [
    [1_000_000, 1_500_000], [2_500_000, 1_500_000]
  ]);
  for (const plate of blurs) assertClearPlate(doc, plate);

  const principalPieces = doc.tracks.find(track => track.id === 'T1').segments;
  assert.deepEqual(principalPieces.map(segment => [segment.target_timerange.start, segment.clip.alpha]), [
    [0, 1], [1_000_000, 0], [2_500_000, 0], [4_000_000, 1]
  ]);
  for (const segment of principalPieces) {
    assert.equal(segment.volume, 1);
    assert.deepEqual(segment.keyframe_refs, ['NATIVE-REF']);
    assert.ok(segment.common_keyframes.some(group => group.property_type === 'KFTypePositionX'));
  }
  // Every piece has a private mask (a shared one was deleted under its sibling on a layout
  // switch) and only the last piece of each clip keeps that clip's end transition.
  const maskOf = segment => segment.extra_material_refs.find(id => doc.materials.common_mask.some(m => m.id === id));
  const pieceMasks = principalPieces.map(maskOf);
  assert.ok(pieceMasks.every(Boolean));
  assert.equal(new Set(pieceMasks).size, 4, 'distinct private mask ids');
  assert.deepEqual([pieceMasks[0], pieceMasks[2]], ['NATIVE-MASK', 'NATIVE-MASK-2'], 'the first piece keeps the original refs');
  const transitionsOf = segment => segment.extra_material_refs.filter(id => doc.materials.transitions.some(m => m.id === id));
  assert.deepEqual(principalPieces.map(transitionsOf), [[], ['NATIVE-TRANSITION'], [], ['NATIVE-TRANSITION-2']]);
  assert.deepEqual(principalPieces.map(segment => segment.screen_layout_parent_id),
    ['SUBJECT', 'SUBJECT', 'SUBJECT-2', 'SUBJECT-2']);
}));

test('twelve sequential screen shots reuse readable base lanes and layout switch restores one principal piece', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const doc = addSequentialScreenRecordings(f);
  const result = opLayoutScreen(doc, {
    selector: { desc: 'raw window capture' }, all: true,
    pipSelector: { id: 'SUBJECT' }, __seed: 'TWELVE-SEQUENTIAL'
  });
  assert.equal(result.changed, 12);
  assert.equal(doc.tracks.length, 7, 'cover, principal, recording and four helper lanes');
  const helpers = screenHelperTracks(doc);
  assert.equal(helpers.length, 4);
  assert.deepEqual(helpers.map(track => track.name), [
    'layout-screen-background', 'layout-screen-frame', 'layout-screen-pip', 'layout-screen-pip-ring'
  ]);
  assert.deepEqual(helpers.map(track => track.segments.length), [12, 12, 12, 12]);

  const principalTrack = doc.tracks.find(track => track.segments.some(segment => segment.id === 'SUBJECT'));
  const selected = principalTrack.segments.find(segment => segment.target_timerange.start === 15_000_000);
  assert.equal(selected.clip.alpha, 0);
  opLayoutApply(doc, { layout: 'full-face', selector: { id: selected.id }, __seed: 'ONE-SWITCH' });
  const pieces = principalTrack.segments;
  assert.equal(pieces.find(segment => segment.id === selected.id).clip.alpha, 1);
  assert.equal(pieces.filter(segment => segment.clip.alpha === 0).length, 11);
  assert.equal(pieces.filter(segment => segment.screen_layout_hidden === true).length, 11);
  assert.equal(screenLayers(doc).filter(segment => segment.screen_recording_id === 'RECORDING-3').length, 0,
    'switching one covered span cleans only that recording treatment');
  assert.equal(screenHelperTracks(doc).length, 4, 'nonempty helper lanes remain reusable');
}));

test('layout switch restores a native-saved hidden alpha carrier without sidecar metadata', () => {
  const f = fixture();
  const doc = activeDoc(f);
  const subject = subjectOf(doc);
  const position = { property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 2_000_000, values: [0.1] }] };
  subject.clip.alpha = 0;
  subject.keyframe_refs = ['NATIVE-REF'];
  subject.common_keyframes = [position, {
    property_type: 'KFTypeAlpha',
    keyframe_list: [{ time_offset: 2_000_000, values: [0] }, { time_offset: 3_000_000, values: [0] }]
  }];
  opLayoutApply(doc, { layout: 'full-face', selector: { id: subject.id }, __seed: 'STRIPPED-HIDDEN' });
  assert.equal(subject.clip.alpha, 1);
  assert.deepEqual(subject.keyframe_refs, ['NATIVE-REF']);
  assert.deepEqual(subject.common_keyframes, [position]);
});

test('switching a complete screen span removes its layers and prunes empty helper lanes', () => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'CLEANUP' });
  opLayoutApply(doc, { layout: 'full-face', selector: { id: 'SUBJECT' }, __seed: 'CLEANUP-SWITCH' });
  assert.equal(screenLayers(doc).length, 0);
  assert.equal(screenHelperTracks(doc).length, 0);
});

test('overlapping screen owners stay isolated and foreign tracks remain untouched', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  const principal = subjectOf(doc);
  principal.target_timerange = { start: 0, duration: 7_000_000 };
  principal.source_timerange = { start: 2_000_000, duration: 7_000_000 };
  doc.materials.videos.find(item => item.id === 'VIDEO').duration = 7_000_000;
  const firstTrack = doc.tracks.find(track => track.name === 'screen-source');
  const second = structuredClone(firstTrack.segments[0]);
  second.id = 'RECORDING-B';
  second.target_timerange = { start: 2_000_000, duration: 5_000_000 };
  second.source_timerange = { start: 2_000_000, duration: 5_000_000 };
  firstTrack.segments[0].desc = 'raw window capture';
  doc.tracks.push({ id: 'SCREEN-B-TRACK', type: 'video', flag: 2, name: 'screen-source-b', segments: [second] });
  const foreign = {
    id: 'FOREIGN-SEGMENT', material_id: 'VIDEO', desc: 'editor:foreign', volume: 1,
    target_timerange: { start: 0, duration: 1_000_000 }, source_timerange: { start: 0, duration: 1_000_000 },
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 }
  };
  doc.tracks.splice(1, 0, { id: 'FOREIGN-TRACK', type: 'video', flag: 2, name: 'editor-notes', segments: [foreign] });

  opLayoutScreen(doc, {
    selector: { desc: 'raw window capture' }, all: true,
    pipSelector: { id: 'SUBJECT' }, __seed: 'OVERLAP-OWNERS'
  });

  const layers = screenLayers(doc);
  assert.equal(layers.filter(segment => segment.screen_recording_id === 'RECORDING').length, 4);
  assert.equal(layers.filter(segment => segment.screen_recording_id === 'RECORDING-B').length, 4);
  assert.equal(screenHelperTracks(doc).length, 8);
  assert.ok(doc.tracks.some(track => track.name === 'layout-screen-frame'));
  assert.ok(doc.tracks.some(track => track.name === 'layout-screen-frame--RECORDING-B'));
  const keptForeign = doc.tracks.find(track => track.id === 'FOREIGN-TRACK').segments[0];
  assert.equal(keptForeign.id, 'FOREIGN-SEGMENT');
  assert.equal(keptForeign.desc, 'editor:foreign');
  assert.deepEqual(keptForeign.target_timerange, { start: 0, duration: 1_000_000 });
  assert.equal(keptForeign.clip.alpha, 1);
  for (const owner of ['RECORDING', 'RECORDING-B']) {
    const recordingIndex = doc.tracks.findIndex(track => track.segments.some(segment => segment.id === owner));
    const roleIndex = role => doc.tracks.findIndex(track => track.segments.some(segment =>
      segment.desc === `layout:screen-${role}` && segment.screen_recording_id === owner));
    assert.ok(roleIndex('blur') < recordingIndex);
    assert.ok(recordingIndex < roleIndex('frame'));
    assert.ok(roleIndex('frame') < roleIndex('pip'));
    assert.ok(roleIndex('pip') < roleIndex('pip-ring'));
  }
}));

test('layout screen rejects an invalid source window without expanding shared media duration', () => {
  const f = fixture();
  const { screen } = addScreenRecording(f);
  const doc = activeDoc(f);
  const material = doc.materials.videos.find(item => item.id === 'SCREEN');
  material.duration = 2_000_000;
  assert.throws(
    () => opLayoutScreen(doc, {
      media: screen, at: 0, duration: 1, src: 1, srcDur: 2,
      width: 720, height: 1050, __seed: 'BAD-SOURCE'
    }, { projectDir: f.project }),
    error => error.code === 'SOURCE_AFTER_END'
  );
  assert.equal(material.duration, 2_000_000);
  assert.equal(doc.tracks.find(track => track.name === 'screen-source').segments.length, 1);
});

test('recordings whose times meet but for a rounding are neighbours, and a second run finds them again', () => {
  const f = fixture(), media = path.join(f.temp, 'new-screen.mp4');
  fs.writeFileSync(media, 'screen');
  const doc = activeDoc(f);
  const place = (at, duration, src) => opLayoutScreen(doc, { media, at, duration, src, track: 'shots', width: 720, height: 1050,
    mediaDuration: 9_000_000, localize: false, __seed: 'NEIGHBOURS' }, { projectDir: f.project });
  for (let run = 0; run < 2; run++) {
    place(0, 1.066667, 0);
    place(1.066666, 0.933334, 2);
    assert.deepEqual(doc.tracks.find(t => t.name === 'shots').segments.map(s => [s.target_timerange, s.source_timerange, s.speed]), [
      [{ start: 0, duration: 1_066_667 }, { start: 0, duration: 1_066_667 }, 1],
      [{ start: 1_066_667, duration: 933_333 }, { start: 2_000_000, duration: 933_333 }, 1]]);
  }
  assert.throws(() => place(1.9, 1, 4), { code: 'CLIP_OVERLAP' });
});

test('--at takes the clip that the layout is for: the face, or what is not the face', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const chosen = (name, opts = {}) => buildLayoutSpec(f.project, name, { at: [1], ...opts }).operations.map(op => op.selector.id);
  assert.deepEqual([chosen('circle'), chosen('split-screen'), chosen('background')], [['SUBJECT'], ['SUBJECT'], ['SUBJECT']]);
  assert.deepEqual([chosen('screen'), chosen('broll', { row: 500 })], [['RECORDING'], ['RECORDING']]);
  assert.deepEqual(chosen('circle', { track: 2 }), ['RECORDING'], 'a track that you name is the track you get');
  const doc = activeDoc(f);
  doc.tracks.push({ ...structuredClone(doc.tracks[2]), id: 'T3', name: 'more', segments: [{ ...doc.tracks[2].segments[0], id: 'SECOND' }] });
  writeDoc(f.timelineDir, doc);
  assert.deepEqual(chosen('circle'), ['SUBJECT']);
  assert.throws(() => chosen('broll', { row: 500 }), { code: 'SELECTOR_AMBIGUOUS',
    message: '3 segments cover 1s: track 1 "usage-10pct", track 2 "screen-source", track 3 "more". Re-run with --track NAME|N.' });
}));

test('--at refuses where a clip beside the talking head is called a face too', () => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f), [face, recording] = doc.materials.videos;
  face.path = '/x/IMG_2231.mp4'; recording.path = '/x/living-room.mp4';
  subjectOf(doc).desc = 'scene 1';   // the label of `capcutctl new`
  doc.tracks.splice(1, 0, doc.tracks.pop());
  writeDoc(f.timelineDir, doc);
  const chosen = (name, opts) => buildLayoutSpec(f.project, name, { at: [1], ...opts }).operations.map(op => op.selector.id);
  for (const name of ['circle', 'broll']) assert.throws(() => chosen(name, { row: 500 }), { code: 'SELECTOR_AMBIGUOUS' }, name);
  assert.deepEqual(chosen('circle', { track: 2 }), ['SUBJECT']);
});

test('--at never takes a graphic, a bar, a logo or a photo for the recording', () => withPlate(() => {
  const f = fixture();
  const chosen = (name = 'broll') => buildLayoutSpec(f.project, name, { at: [1], row: 500 }).operations.map(op => op.selector.id);
  const alone = readJson(path.join(f.timelineDir, 'draft_info.json'));
  const lay = (doc, id, desc, material) => {
    doc.materials.videos.push({ id, path: `/${id}-face.mov`, duration: 9_000_000, width: 1080, height: 1920, ...material });
    doc.tracks.push({ ...doc.tracks[1], id: `T-${id}`, name: id, segments: [{ ...subjectOf(doc), id, material_id: id, desc,
      target_timerange: { start: 500_000, duration: 1_000_000 } }] });
  };
  const others = [['super', 'mograph:super-1', { type: 'video' }], ['saved', '', { type: 'video', capcutctl_mograph: { id: 'super-2' } }],
    ['bar', 'layout:seam-bar', { type: 'photo' }], ['logo', 'sig:logo', { type: 'video' }], ['still', '', { type: 'photo' }],
    ['title', 'motion:title:f1:d1', { type: 'video' }], ['pointer', 'cursor:halo:1', { type: 'video' }]];
  const ledger = path.join(f.project, LEDGER_RELATIVE);
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  for (const other of others) for (const savedInCapcut of [false, true]) {
    const doc = structuredClone(alone);
    lay(doc, ...other);
    if (savedInCapcut) doc.materials.videos.at(-1).path = '/x.mov';   // called nothing at all
    fs.writeFileSync(ledger, JSON.stringify(metaRecord([doc])));
    if (savedInCapcut) {   // it takes the labels away, and only the ledger has them
      delete doc.materials.videos.at(-1).capcutctl_mograph;
      delete doc.tracks.at(-1).segments[0].desc;
    }
    writeDoc(f.timelineDir, doc);
    assert.throws(() => chosen(), { code: 'SELECTOR_AMBIGUOUS' }, `${other[0]} ${savedInCapcut}`);
    assert.deepEqual(chosen('circle'), ['SUBJECT'], `${other[0]} is no second face`);
  }
  const doc = structuredClone(alone);
  lay(doc, 'recording', 'layout:screen-recording', { type: 'video', path: '/settings.mov' });
  for (const other of others) lay(doc, ...other);
  writeDoc(f.timelineDir, doc);
  assert.deepEqual(chosen(), ['recording']);
}));

test('layout screen validates new media bounds and fills a missing stored duration', () => {
  const f = fixture();
  const media = path.join(f.temp, 'new-screen.mp4');
  fs.writeFileSync(media, 'screen');
  const doc = activeDoc(f);
  const op = { media, at: 0, duration: 2, src: 1, srcDur: 2,
    width: 720, height: 1050, mediaDuration: 2_000_000, localize: false };
  const before = structuredClone(doc);
  assert.throws(() => opLayoutScreen(doc, op, { projectDir: f.project }), { code: 'SOURCE_AFTER_END' });
  assert.deepEqual(doc, before);
  doc.materials.videos.push({ id: 'NEW', type: 'video', path: media });
  opLayoutScreen(doc, { ...op, src: 0 }, { projectDir: f.project });
  assert.equal(doc.materials.videos.find(m => m.id === 'NEW').duration, 2_000_000);
  // Lengths are typed in milliseconds: a window that ends 0.4 ms past the file ends with the file.
  const short = activeDoc(f);
  opLayoutScreen(short, { ...op, src: 0, mediaDuration: 1_999_600 }, { projectDir: f.project });
  const added = short.materials.videos.find(m => m.path === media).id;
  const [clip] = short.tracks.flatMap(t => t.segments).filter(s => s.material_id === added);
  assert.deepEqual([clip.source_timerange.duration, clip.target_timerange.duration], [1_999_600, 2_000_000]);
  // The command line reads the length before the operation does, with the same millisecond of room.
  const typed = mediaDuration => buildScreenLayoutSpec({ media, at: 0, duration: 2, width: 720, height: 1050, mediaDuration });
  assert.equal(typed(1_999_600).operations.length, 1);
  assert.throws(() => typed(1_990_000), { code: 'BAD_SOURCE_WINDOW' });
});

test('layout screen is idempotent and buildLayoutSpec exposes the wiring operation', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const spec = buildLayoutSpec(f.project, 'screen', {
    segments: ['RECORDING'], pipSegmentId: 'SUBJECT'
  });
  assert.equal(spec.name, 'layout-screen');
  assert.equal(spec.operations.length, 1);
  assert.equal(spec.operations[0].op, 'layout.screen');
  assert.deepEqual(spec.operations[0].pipSelector, { id: 'SUBJECT' });

  const doc = activeDoc(f);
  const operation = { ...spec.operations[0], __seed: 'SCREEN-IDEMPOTENT' };
  opLayoutScreen(doc, operation, { projectDir: f.project });
  const first = stableJson(doc);
  opLayoutScreen(doc, operation, { projectDir: f.project });
  assert.equal(stableJson(doc), first, 're-running with the same seed must not add or reorder layers');
  assert.equal(doc.tracks.flatMap(track => track.segments).filter(s => s.desc === 'layout:screen-frame').length, 1);
  assert.equal(doc.tracks.flatMap(track => track.segments).filter(s => s.desc === 'layout:screen-pip').length, 1);
  assert.equal(doc.tracks.flatMap(track => track.segments).filter(s => s.desc === 'layout:screen-pip-ring').length, 1);
  assert.equal(doc.tracks.flatMap(track => track.segments).filter(s => s.desc === 'layout:screen-blur').length, 1);
  assert.equal(doc.materials.common_mask.length, 2);
  assert.equal((doc.materials.video_effects || []).length, 0, 'no Blur effect');
}));

test('layout screen accepts the media/at/duration contract emitted by the CLI', () => withPlate(() => {
  const f = fixture();
  const media = path.join(f.temp, 'rl2-take', 'screen.mp4');
  fs.mkdirSync(path.dirname(media), { recursive: true });
  fs.writeFileSync(media, 'screen-contract');
  const operation = {
    op: 'layout.screen', contract: 'layout.screen.v1', __seed: 'SCREEN-CONTRACT',
    media, at: 2.5, duration: 4, src: 1, srcDur: 4,
    width: 720, height: 1050, mediaDuration: 10_000_000,
    track: 'screen', preset: 'screenRecording', frame: 'screen-frame', localize: true
  };
  const root = rootDoc(f);
  const active = activeDoc(f);
  const rootResult = opLayoutScreen(root, operation, { projectDir: f.project });
  const activeResult = opLayoutScreen(active, operation, { projectDir: f.project });
  assert.deepEqual(activeResult, rootResult);

  const recording = active.tracks.flatMap(track => track.segments)
    .find(segment => segment.desc === 'layout:screen-recording');
  assert.ok(recording);
  assert.deepEqual(recording.target_timerange, { start: 2_500_000, duration: 4_000_000 });
  assert.deepEqual(recording.source_timerange, { start: 1_000_000, duration: 4_000_000 });
  assert.deepEqual(recording.clip, presets().screenRecording.recording.clip);
  assert.equal(active.tracks.find(track => track.segments.includes(recording)).name, 'screen');
  const material = active.materials.videos.find(item => item.id === recording.material_id);
  assert.ok(material.path.endsWith('/Resources/CapcutctlMedia/rl2-take__screen.mp4'));
  assert.equal(material.original_path, media);
  assert.equal(material.width, 720);
  assert.equal(material.height, 1050);
  assert.equal(material.duration, 10_000_000);
  assert.ok(active.tracks.flatMap(track => track.segments).some(s => s.desc === 'layout:screen-frame'));
  assert.ok(active.tracks.flatMap(track => track.segments).some(s => s.desc === 'layout:screen-pip'));
  assert.ok(active.tracks.flatMap(track => track.segments).some(s => s.desc === 'layout:screen-pip-ring'));
  assert.ok(active.tracks.flatMap(track => track.segments).some(s => s.desc === 'layout:screen-blur'));
}));

test('layout screen requires a pip source when no principal clip overlaps the recording', () => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  const subject = subjectOf(doc);
  subject.target_timerange = { start: 8_000_000, duration: 1_000_000 };
  assert.throws(
    () => opLayoutScreen(doc, { selector: { id: 'RECORDING' }, __seed: 'NO-PIP' }, { projectDir: f.project }),
    error => error.code === 'PIP_SELECTOR_REQUIRED' && /pipSelector/.test(error.message)
  );
});

test('layout.screen rejects the main track and arbitrary video selectors', () => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  assert.equal(isScreenRecordingSegment(doc, subjectOf(doc)), false);
  assert.throws(
    () => opLayoutScreen(doc, { selector: { id: 'SUBJECT' }, pipSelector: { id: 'SUBJECT' } }),
    error => error.code === 'NOT_SCREEN_RECORDING'
  );

  const recording = doc.tracks.find(track => track.name === 'screen-source').segments[0];
  doc.tracks.find(track => track.name === 'screen-source').segments = [];
  doc.tracks[0].segments = [recording];
  assert.throws(
    () => opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' } }),
    error => error.code === 'MAIN_TRACK'
  );
});

test('layout.screen repairs a misplaced generated lane and refuses an unsafe lane', () => {
  const repaired = fixture();
  addScreenRecording(repaired);
  const doc = activeDoc(repaired);
  doc.tracks.push({ id: 'MISPLACED', type: 'video', flag: 2, name: 'layout-screen-frame', segments: [] });
  opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'REPAIR' });
  const recordingIndex = doc.tracks.findIndex(track => track.segments.some(segment => segment.id === 'RECORDING'));
  const frameIndex = doc.tracks.findIndex(track => track.name === 'layout-screen-frame');
  assert.equal(frameIndex, recordingIndex + 1, 'frame lane is restored directly above the recording');
  assert.equal(doc.tracks[frameIndex].flag, 2);

  const unsafe = fixture();
  addScreenRecording(unsafe);
  const unsafeDoc = activeDoc(unsafe);
  unsafeDoc.tracks.push({ id: 'UNSAFE', type: 'video', flag: 1, name: 'layout-screen-frame', segments: [] });
  assert.throws(
    () => opLayoutScreen(unsafeDoc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'REFUSE' }),
    error => error.code === 'UNSAFE_SCREEN_LANE'
  );
});

test('layout.screen --all scopes same-range cleanup and generated lanes by recording identity', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  const firstTrack = doc.tracks.find(track => track.name === 'screen-source');
  const first = firstTrack.segments[0];
  first.desc = 'layout:screen-recording';
  const secondMaterial = { ...doc.materials.videos.find(material => material.id === 'SCREEN'), id: 'SCREEN-B' };
  doc.materials.videos.push(secondMaterial);
  const second = structuredClone(first);
  second.id = 'RECORDING-B';
  second.material_id = 'SCREEN-B';
  second.screen_recording_id = undefined;
  doc.tracks.push({ id: 'SCREEN-B-TRACK', type: 'video', flag: 2, name: 'screen-source-b', segments: [second] });

  const operation = {
    selector: { desc: 'layout:screen-recording' }, all: true,
    pipSelector: { id: 'SUBJECT' }, __seed: 'SAME-RANGE'
  };
  const result = opLayoutScreen(doc, operation);
  assert.equal(result.changed, 2);
  const layers = doc.tracks.flatMap(track => track.segments)
    .filter(segment => ['layout:screen-frame', 'layout:screen-pip', 'layout:screen-pip-ring', 'layout:screen-blur'].includes(segment.desc));
  assert.equal(layers.filter(segment => segment.screen_recording_id === 'RECORDING').length, 4);
  assert.equal(layers.filter(segment => segment.screen_recording_id === 'RECORDING-B').length, 4);
  assert.ok(doc.tracks.some(track => track.name === 'layout-screen-frame--RECORDING-B'));
  assert.equal(new Set(layers.map(segment => segment.id)).size, 8);

  opLayoutScreen(doc, { selector: { id: 'RECORDING-B' }, pipSelector: { id: 'SUBJECT' }, __seed: 'SAME-RANGE' });
  const after = doc.tracks.flatMap(track => track.segments)
    .filter(segment => ['layout:screen-frame', 'layout:screen-pip', 'layout:screen-pip-ring', 'layout:screen-blur'].includes(segment.desc));
  assert.equal(after.filter(segment => segment.screen_recording_id === 'RECORDING').length, 4);
  assert.equal(after.filter(segment => segment.screen_recording_id === 'RECORDING-B').length, 4);
}));

test('layout.screen runs transactionally across root and timeline mirrors and retries cleanly', () => {
  const f = fixture();
  addScreenRecording(f);
  const spec = buildLayoutSpec(f.project, 'screen', {
    segments: ['RECORDING'], pipSegmentId: 'SUBJECT'
  });
  const first = applySpec(f.project, spec, { forceRunning: true });
  assert.equal(first.committed, true);

  const logicalIds = doc => ({
    tracks: doc.tracks.map(track => [track.id, track.name, track.segments.map(segment => segment.id)]),
    masks: (doc.materials.common_mask || []).map(item => item.id),
    effects: (doc.materials.video_effects || []).map(item => item.id)
  });
  const root = rootDoc(f);
  const active = activeDoc(f);
  assert.deepEqual(logicalIds(root), logicalIds(active));
  for (const dir of [f.project, f.timelineDir]) {
    const hashes = ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']
      .map(name => fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.equal(new Set(hashes).size, 1);
  }
  const rootBefore = stableJson(root);
  const activeBefore = stableJson(active);
  const second = applySpec(f.project, spec, { forceRunning: true });
  assert.equal(second.committed, false);
  assert.equal(stableJson(rootDoc(f)), rootBefore);
  assert.equal(stableJson(activeDoc(f)), activeBefore);
});

// ---- review B3: subject safety, screen frame, blur repair, framing guards ----------------------

const findSeg = (doc, id) => doc.tracks.flatMap(track => track.segments || []).find(segment => segment.id === id);

test('layout.apply never deletes its own subject, whatever the desc, and never tags it layout:*', () => {
  for (const name of Object.keys(presets().layouts)) {
    const f = fixture();
    const doc = activeDoc(f);
    subjectOf(doc).desc = '';
    opLayoutApply(doc, { layout: name, selector: { id: 'SUBJECT' }, __seed: `EMPTY-${name}` });
    const subject = subjectOf(doc);
    assert.ok(subject, `${name}: the subject survives an empty desc`);
    assert.ok(!String(subject.desc || '').startsWith('layout:'), `${name}: desc stays the editor's, got ${subject.desc}`);
    assert.equal(subject.capcutctl_layout, name);
    // a second run (the old tag would now be on the subject) still keeps it
    opLayoutApply(doc, { layout: name, selector: { id: 'SUBJECT' }, __seed: `EMPTY-${name}` });
    assert.ok(subjectOf(doc), `${name}: re-running keeps the subject`);
  }
  const f = fixture();
  const doc = activeDoc(f);
  subjectOf(doc).desc = 'layout:circle';   // what an older version wrote
  opLayoutApply(doc, { layout: 'split-screen', selector: { id: 'SUBJECT' }, __seed: 'OLD-TAG' });
  assert.ok(subjectOf(doc), 'an old layout:circle tag no longer makes the subject a plate');
  assert.equal(subjectOf(doc).desc, '');
  assert.ok(doc.tracks.flatMap(t => t.segments).some(s => s.desc === 'layout:seam-bar'));
});

test('layout auto with an empty face desc and B-roll below keeps the face and adds the seam bar', () => {
  const f = fixture();
  const mutate = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT').desc = '';
    doc.materials.videos.push({ id: 'BROLL', type: 'video', path: path.join(f.temp, 'face.mp4'), duration: 10_000_000, width: 1080, height: 1920 });
    doc.tracks.splice(1, 0, { id: 'T-BROLL', type: 'video', flag: 2, attribute: 0, name: 'broll', segments: [{
      id: 'BROLL-SEG', material_id: 'BROLL', extra_material_refs: [], enable_video_mask: false, speed: 1, volume: 0,
      render_index: 1, desc: 'shot', source_timerange: { start: 0, duration: 5_000_000 },
      target_timerange: { start: 0, duration: 5_000_000 },
      clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 } }] });
    writeDoc(dir, doc);
  };
  mutate(f.project); mutate(f.timelineDir);
  const spec = buildLayoutSpec(f.project, 'auto', {});
  assert.deepEqual(spec.operations.map(o => [o.layout, o.selector.id]), [['split-screen', 'SUBJECT']]);
  applySpec(f.project, spec, { forceRunning: true });
  for (const doc of [activeDoc(f), rootDoc(f)]) {
    assert.ok(subjectOf(doc), 'the face survives layout auto');
    assert.ok(findSeg(doc, 'BROLL-SEG'), 'the B-roll under it survives');
    assert.equal(doc.tracks.flatMap(t => t.segments).filter(s => s.desc === 'layout:seam-bar').length, 1);
  }
});

test('full-face over a whole screen span hides the recording (alpha 0) and layout screen shows it again', () => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'HIDE' });
  opLayoutApply(doc, { layout: 'full-face', selector: { id: 'SUBJECT' }, __seed: 'HIDE-SWITCH' });
  const recording = findSeg(doc, 'RECORDING');
  assert.ok(recording, 'the recording is kept, not deleted');
  assert.equal(recording.clip.alpha, 0, 'and hidden, so the face is full frame');
  assert.equal(subjectOf(doc).clip.alpha, 1);
  assert.equal(screenLayers(doc).length, 0);
  opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'HIDE' });
  const again = findSeg(doc, 'RECORDING');
  assert.notEqual(again.clip.alpha, 0, 'layout screen shows the recording again');
  assert.equal(again.screen_layout_recording_hidden, undefined);
});

test('switching layout clears the old camera keys but keeps alpha, and the same layout keeps them', () => {
  for (const name of ['circle', 'split-screen']) {
    const f = fixture();
    const doc = activeDoc(f);
    opScaleKeyframe(doc, { selector: { id: 'SUBJECT' }, at: 1, ramp: 0.25, hold: 1, __seed: 'PUSH' });
    const alpha = { property_type: 'KFTypeAlpha', keyframe_list: [{ time_offset: 2_000_000, values: [1] }] };
    subjectOf(doc).common_keyframes.push(alpha);
    assert.ok(subjectOf(doc).common_keyframes.some(k => k.property_type === 'KFTypeScaleX'));
    const result = opLayoutApply(doc, { layout: name, selector: { id: 'SUBJECT' }, __seed: 'SWITCH' });
    assert.ok(result.clearedCameraKeys > 0);
    assert.ok(!subjectOf(doc).common_keyframes.some(k => k.property_type === 'KFTypeScaleX'), `${name}: no stale scale`);
    assert.deepEqual(subjectOf(doc).common_keyframes, [alpha], `${name}: alpha survives`);
  }
  const f = fixture();
  const doc = activeDoc(f);
  opLayoutApply(doc, { layout: 'split-screen', selector: { id: 'SUBJECT' }, __seed: 'SPLIT' });
  opScaleKeyframe(doc, { selector: { id: 'SUBJECT' }, at: 1, focus: [400, 1200, 600, 400], hold: 1, __seed: 'FOCUS' });
  const keys = structuredClone(subjectOf(doc).common_keyframes);
  assert.ok(keys.length);
  const again = opLayoutApply(doc, { layout: 'split-screen', selector: { id: 'SUBJECT' }, __seed: 'SPLIT' });
  assert.equal(again.clearedCameraKeys, 0);
  assert.deepEqual(subjectOf(doc).common_keyframes, keys, 'the same layout keeps a deliberate move');
});

test('the indigo frame is sized from the recording, and a landscape capture is refused', () => {
  const preset = presets().screenRecording.frame.clip;
  assert.deepEqual(screenFrameClip(720, 1050), preset, 'the measured rl2 window keeps the preset bytes');
  const tall = screenFrameClip(1440, 1998);
  assert.ok(Math.abs(tall.scale.y - 0.7515) < 1e-3, `1440x1998 y ${tall.scale.y}`);
  assert.ok(Math.abs(tall.scale.x - 1.05) < 1e-9);
  const phone = screenFrameClip(576, 1024);
  assert.ok(Math.abs(phone.scale.y - 0.9271) < 1e-3, `576x1024 y ${phone.scale.y}`);
  assert.ok(Math.abs(phone.scale.x - 1.05) < 1e-9);

  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  Object.assign(doc.materials.videos.find(m => m.id === 'SCREEN'), { width: 1440, height: 1998 });
  opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'TALL' });
  const frame = screenLayers(doc).find(s => s.desc === 'layout:screen-frame');
  assert.ok(Math.abs(frame.clip.scale.y - 0.7515) < 1e-3);

  const wide = fixture();
  addScreenRecording(wide);
  const wideDoc = activeDoc(wide);
  Object.assign(wideDoc.materials.videos.find(m => m.id === 'SCREEN'), { width: 3456, height: 1998 });
  const before = stableJson(wideDoc);
  assert.throws(() => opLayoutScreen(wideDoc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' } }),
    error => error.code === 'SCREEN_NEEDS_PORTRAIT_WINDOW' && /layout broll/.test(error.message));
  assert.equal(stableJson(wideDoc), before, 'refused before any change');
  const media = path.join(wide.temp, 'wide.mp4');
  fs.writeFileSync(media, 'wide');
  assert.throws(() => opLayoutScreen(activeDoc(wide), { media, at: 0, duration: 1, width: 3456, height: 1998,
    mediaDuration: 2_000_000, localize: false }, { projectDir: wide.project }), { code: 'SCREEN_NEEDS_PORTRAIT_WINDOW' });
  assert.throws(() => buildScreenLayoutSpec({ media, at: 0, duration: 1, width: 3456, height: 1998 }),
    { code: 'SCREEN_NEEDS_PORTRAIT_WINDOW' });
});

test('layout broll guards an explicit scale against the blank band too', () => {
  assert.throws(() => brollFocus({ sourceWidth: 1920, sourceHeight: 1050, row: 525, scale: 1.02 }),
    error => error.code === 'BROLL_TOO_SHORT' && /1\.08/.test(error.message));
  const snapped = brollFocus({ sourceWidth: 1920, sourceHeight: 1050, row: 525, scale: 1.08 });
  assert.equal(snapped.snapped, true);
  assert.ok(Math.abs(snapped.scale - 1.0836) < 1e-3, `snapped to ${snapped.scale}`);
  const exact = brollFocus({ sourceWidth: 1920, sourceHeight: 1050, row: 525, scale: 1.085 });
  assert.ok(exact.window[0] >= 0 && exact.window[1] <= 1050, `window ${exact.window}`);
  assert.throws(() => brollFocus({ sourceWidth: 1920, sourceHeight: 1050, row: 525 }),
    error => error.code === 'BROLL_NEEDS_SCREEN_LAYOUT' && /--scale 1\.08/.test(error.message));
  // On a square canvas the upper part is lower, so the same recording fills it without a crop.
  assert.throws(() => brollFocus({ sourceWidth: 1920, sourceHeight: 1050, row: 525, scale: 0.9, canvas: [1080, 1080] }),
    error => error.code === 'BROLL_TOO_SMALL' && error.details.minScale === 1);

  const f = fixture();
  const doc = activeDoc(f);
  addLandscapeBroll(doc);
  assert.throws(() => opLayoutBroll(doc, { selector: { id: 'LANDSCAPE-SEGMENT' }, row: 540, crop: { top: 0 } }),
    { code: 'BROLL_NEEDS_SCREEN_LAYOUT' }, 'a crop alone frames nothing, so the guard stays on');
});

function blurFixture(f, segments, effects, extra = {}) {
  fs.writeFileSync(path.join(f.temp, 'still.png'), 'png');
  const mutate = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    const subject = doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT');
    doc.materials.videos.push(
      { id: 'BROLL', type: 'video', path: path.join(f.temp, 'face.mp4'), duration: 20_000_000, width: 1080, height: 1920 },
      { id: 'STILL', type: 'photo', path: path.join(f.temp, 'still.png'), duration: 10_800_000_000, width: 1080, height: 1920 });
    (doc.materials.video_effects ||= []).push(...structuredClone(effects));
    if (extra.canvases) doc.materials.canvases = structuredClone(extra.canvases);
    doc.tracks.push({ id: 'T-EXTRA', type: 'video', flag: 2, attribute: 0, name: '',
      segments: segments.map(s => ({ ...structuredClone(subject), ...structuredClone(s) })) });
    writeDoc(dir, doc);
  };
  mutate(f.project); mutate(f.timelineDir);
}

test('blur repair matches the effect by id, repairs canvas blurs and stills, and spares brand graphics', () => withPlate(() => {
  const f = fixture();
  blurFixture(f, [
    { id: 'LOCAL-BLUR', material_id: 'BROLL', desc: 'shot', extra_material_refs: ['B2'],
      target_timerange: { start: 0, duration: 1_000_000 } },
    { id: 'RES-BLUR', material_id: 'BROLL', desc: 'shot', extra_material_refs: ['B3'],
      target_timerange: { start: 1_000_000, duration: 1_000_000 } },
    { id: 'STILL-BLUR', material_id: 'STILL', desc: 'photo', extra_material_refs: ['B4'],
      target_timerange: { start: 2_000_000, duration: 1_000_000 } },
    { id: 'LOGO', material_id: 'STILL', desc: 'sig:logo', extra_material_refs: ['B5'],
      target_timerange: { start: 3_000_000, duration: 1_000_000 } },
  ], [
    { id: 'B2', name: '模糊', type: 'video_effect', effect_id: '7399464929830423813' },
    { id: 'B3', name: '', type: 'video_effect', resource_id: '7399464929830423813' },
    { id: 'B4', name: 'Blur', type: 'video_effect' },
    { id: 'B5', name: 'Blur', type: 'video_effect' },
  ]);
  // CapCut's own Background → Blur fill on the face
  const canvas = dir => {
    const doc = readJson(path.join(dir, 'draft_info.json'));
    doc.materials.canvases = [{ id: 'C1', type: 'canvas_blur', blur: 0.375, color: '', image: '', album_image: '', image_id: '', image_name: '' }];
    doc.tracks.flatMap(t => t.segments).find(s => s.id === 'SUBJECT').extra_material_refs = ['C1'];
    writeDoc(dir, doc);
  };
  canvas(f.project); canvas(f.timelineDir);

  const found = blurredBackgrounds(activeDoc(f)).map(b => [b.kind, b.id]).sort();
  assert.deepEqual(found, [['blurred-media', 'STILL-BLUR'], ['blurred-video', 'LOCAL-BLUR'], ['blurred-video', 'RES-BLUR'], ['canvas', 'SUBJECT']]);

  const result = applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  const op = result.result[0].operations[0];
  assert.equal(op.unblurred.canvases, 1);
  assert.ok(op.changed >= 4);
  for (const doc of [activeDoc(f), rootDoc(f)]) {
    assert.deepEqual(blurredBackgrounds(doc), []);
    for (const id of ['LOCAL-BLUR', 'RES-BLUR', 'STILL-BLUR']) assert.deepEqual(findSeg(doc, id).extra_material_refs, [], id);
    assert.deepEqual(findSeg(doc, 'LOGO').extra_material_refs, ['B5'], 'the logo reveal blurs on purpose');
    assert.deepEqual(doc.materials.video_effects.map(e => e.id), ['B5'], 'orphaned blurs go, by id as well as name');
    assert.deepEqual(subjectOf(doc).extra_material_refs, ['C1'], 'the canvas ref is kept');
    const c1 = doc.materials.canvases.find(c => c.id === 'C1');
    assert.equal(c1.type, 'canvas_color');
    assert.equal(c1.blur, 0);
  }
}));

test('the gate passes clear-background after layout background', () => withPlate(() => {
  const f = fixture();
  blurFixture(f, [{ id: 'LOCAL-BLUR', material_id: 'BROLL', desc: 'shot', extra_material_refs: ['B2'],
    target_timerange: { start: 0, duration: 1_000_000 } }],
    [{ id: 'B2', name: '模糊', type: 'video_effect', effect_id: '7399464929830423813' }]);
  const check = doc => gateReport(doc, { projectDir: f.project }).checks.find(c => c.id === 'clear-background');
  assert.equal(check(activeDoc(f)).ok, false);
  assert.doesNotMatch(check(activeDoc(f)).message, /in CapCut/);
  applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  assert.equal(check(activeDoc(f)).ok, true);
}));

test('face pieces and pips own their extras, so a later switch cannot orphan a sibling', () => withPlate(() => {
  const f = fixture();
  addScreenRecording(f);
  const doc = activeDoc(f);
  doc.materials.speeds.push({ id: 'NATIVE-SPEED', type: 'speed', mode: 0, speed: 1, curve_speed: null });
  doc.materials.common_mask.push({ id: 'NATIVE-MASK', resource_type: 'line', config: { centerY: 0.4 } });
  subjectOf(doc).extra_material_refs = ['NATIVE-SPEED', 'NATIVE-MASK'];
  subjectOf(doc).enable_video_mask = false;
  const recording = findSeg(doc, 'RECORDING');
  recording.target_timerange = { start: 1_000_000, duration: 2_000_000 };
  recording.source_timerange = { start: 0, duration: 2_000_000 };
  const op = { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'PRIVATE' };
  opLayoutScreen(doc, op, { projectDir: f.project });
  const count = d => Object.fromEntries(Object.entries(d.materials).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  const counts = count(doc);
  opLayoutScreen(doc, op, { projectDir: f.project });
  assert.deepEqual(count(doc), counts, 'a rerun keeps material counts stable');

  const pieces = doc.tracks.find(t => t.id === 'T1').segments;
  assert.equal(pieces.length, 3);
  const masksBefore = pieces.slice(0, 2).map(p => structuredClone(doc.materials.common_mask.find(m => p.extra_material_refs.includes(m.id))));
  opLayoutApply(doc, { layout: 'full-face', selector: { id: pieces[2].id }, __seed: 'TAIL' });
  const issues = validateDocument(doc, { checkFiles: false });
  assert.ok(!issues.some(i => i.code === 'MISSING_EXTRA_REF'), JSON.stringify(issues.filter(i => i.code === 'MISSING_EXTRA_REF')));
  assert.ok(!issues.some(i => i.code === 'SHARED_SEGMENT_EXTRA' && i.kind === 'speeds'), 'no speed shared');
  const masksAfter = pieces.slice(0, 2).map(p => doc.materials.common_mask.find(m => p.extra_material_refs.includes(m.id)));
  assert.deepEqual(masksAfter, masksBefore, 'sibling masks unchanged');
  const speedUsers = new Map();
  for (const segment of doc.tracks.flatMap(t => t.segments)) {
    for (const ref of segment.extra_material_refs || []) {
      if (doc.materials.speeds.some(s => s.id === ref)) speedUsers.set(ref, (speedUsers.get(ref) || 0) + 1);
    }
  }
  assert.ok([...speedUsers.values()].every(n => n === 1), `speed ids shared: ${JSON.stringify([...speedUsers])}`);
}));

test('with no room plate, layout screen and layout background warn; with one they do not', () => {
  for (const plate of [false, true]) withPlate(() => {
    const f = fixture();
    addScreenRecording(f);
    const doc = activeDoc(f);
    const screen = opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'WARN' }, { projectDir: f.project });
    const g = fixture();
    applySpec(g.project, buildLayoutSpec(g.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
    const [background] = applySpec(g.project, { version: 1, operations: [{ op: 'layout.background' }] }, { forceRunning: true }).result[0].operations;
    if (plate) {
      assert.equal(screen.warnings, undefined);
      assert.equal(background.warnings, undefined);
    } else {
      assert.throws(() => buildLayoutSpec(g.project, 'background', {}), { code: 'NO_ROOM_PLATE' }, 'a command that can do nothing is no success');
      assert.match(screen.warnings[0], /no room plate \(brand\.background\.plate is not set\): 1 span\(s\) over black/);
      assert.match(background.warnings[0], /no room plate .*: 1 span\(s\) over black/);
    }
  }, { plate });
});

test('a relative room plate lies beside profile.json, and a missing one says where it was looked for', () => withPlate(file => {
  const profile = path.join(path.dirname(file), 'profile.json');
  const set = plate => { fs.writeFileSync(profile, JSON.stringify({ brand: { background: { plate } } })); loadProfile({ refresh: true }); };
  set('room.png');
  assert.deepEqual(plateStatus(), { ok: true, reason: null });
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  applySpec(f.project, buildLayoutSpec(f.project, 'background', {}), { forceRunning: true });
  assertClearPlate(activeDoc(f), activeDoc(f).tracks.find(t => t.name === 'layout-background').segments[0]);
  set('gone.png');
  assert.equal(plateStatus().reason, 'gone.png not found beside profile.json');
  set('/nowhere/gone.png');
  assert.equal(plateStatus().reason, 'gone.png not found');
}));

test('the gate names the moments no clip covers', () => {
  const clip = (start, duration, extra) => ({ target_timerange: { start: start * 1e6, duration: duration * 1e6 }, ...extra });
  const doc = { tracks: [{ type: 'video', segments: [clip(0, 4.313), clip(4.38, 5.62)] },
    { type: 'video', segments: [clip(4, 1, { clip: { alpha: 0 } })] }, { type: 'text', segments: [clip(4, 1)] }] };
  assert.deepEqual(blankMoments(doc, 10), [{ t: 4.31, end: 4.38 }]);
  doc.tracks[1].segments[0].clip.alpha = 1;
  assert.deepEqual(blankMoments(doc, 10), []);
  assert.deepEqual(blankMoments({ tracks: [] }, 10), [{ t: 0, end: 10 }]);
});

test('the gate fails a screen card with nothing under it and passes it over the room plate', () => {
  for (const plate of [false, true]) withPlate(() => {
    const f = fixture();
    addScreenRecording(f);
    const doc = activeDoc(f);
    opLayoutScreen(doc, { selector: { id: 'RECORDING' }, pipSelector: { id: 'SUBJECT' }, __seed: 'CARD' }, { projectDir: f.project });
    const check = gateReport(doc, { projectDir: f.project }).checks.find(c => c.id === 'card-background');
    assert.equal(check.ok, plate, check.message);
    if (!plate) assert.match(check.message, /0–5s \(screen card\).*this video's own background.*brand\.background\.plate/);
  }, { plate });
});

test('a recording that fills the frame is background enough for a circle; bars and see-through files are not', () => withPlate(() => {
  const f = fixture();
  applySpec(f.project, buildLayoutSpec(f.project, 'circle', { segments: ['SUBJECT'] }), { forceRunning: true });
  const over = (file, scale) => {
    const doc = activeDoc(f), { target_timerange, source_timerange } = subjectOf(doc);
    if (file) {
      doc.materials.videos.push({ id: 'UNDER', type: 'video', path: file, duration: 10_000_000, width: 1080, height: 1920 });
      doc.tracks[0].segments.push({ id: 'U', material_id: 'UNDER', desc: 'shot 3', target_timerange, source_timerange,
        clip: { scale: { x: scale, y: scale }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 } });
    }
    return gateReport(doc, { projectDir: f.project }).checks.find(c => c.id === 'card-background').ok;
  };
  assert.deepEqual([over(null), over('/x/shot.mp4', 1), over('/x/shot.mp4', 0.8), over('/x/graphic.mov', 1)], [false, true, false, false]);
}, { plate: false }));

test('scenes picks the keyed transcript whose token matches the take, never the first by name', () => {
  const f = fixture();
  const original = path.join(f.temp, 'Shared', 'face.mp4');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, 'this take is twenty-nine bytes');
  const cache = path.join(path.dirname(original), '.video-index');
  fs.mkdirSync(cache, { recursive: true });
  const size = fs.statSync(original).size;
  // Another take also named face.mp4 sorts first; its token cannot match this file.
  fs.writeFileSync(path.join(cache, 'face.whisper-turbo.aaaa1111.json'), JSON.stringify({
    _token: { size: size + 7 }, segments: [{ start: 1, end: 4, text: 'the other take' }] }));
  const mine = path.join(cache, 'face.whisper-turbo.bbbb2222.json');
  fs.writeFileSync(mine, JSON.stringify({
    _token: { size }, segments: [{ start: 1, end: 4, text: 'this take' }] }));

  const doc = activeDoc(f);
  const material = doc.materials.videos.find(m => m.id === 'VIDEO');
  material.path = original;
  writeDoc(f.timelineDir, doc);
  const row = describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(row.says, 'this take');
  assert.equal(row.transcriptPath, mine);

  // With the source gone there is nothing to tell the two keyed caches apart: refuse, say why.
  fs.rmSync(original);
  fs.writeFileSync(path.join(cache, 'face.whisper-turbo.aaaa1111.json'), JSON.stringify({
    _token: { size }, segments: [{ start: 1, end: 4, text: 'the other take' }] }));
  const gone = describeScenes(f.project, null, true).find(r => r.id === 'SUBJECT');
  assert.equal(gone.transcriptStatus, 'missing');
  assert.match(gone.transcriptNote, /another take/);
});

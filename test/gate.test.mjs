import './helpers/neutral-profile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { finaliseReport, foldXray, gapsOver, gateReport, gateText } from '../src/gate.mjs';
import { presets, splitGaps } from '../src/layouts.mjs';
import { placementFor } from '../src/mograph-geometry.mjs';
import { tmpDir } from './helpers/tmp.mjs';

const US = s => Math.round(s * 1e6);
const range = (a, b) => ({ start: US(a), duration: US(b - a) });

/**
 * A 10s draft: the face on track 1 (masked as `look` from 2s to 8s, full face around it),
 * and whatever fills sit on track 0 under it.
 */
function draft(look, fills = [], extra = {}) {
  const circle = presets().layouts.circle.subject;
  const mask = look === 'circle'
    ? { id: 'MASK', type: 'mask', ...structuredClone(circle.maskTemplate), config: structuredClone(circle.mask) }
    : { id: 'MASK', type: 'mask', name: 'Split', resource_type: 'line', config: { width: 0.28, height: 0, centerY: 0.54 } };
  const face = (id, a, b, masked) => ({ id, material_id: 'FACE', desc: `scene ${id}`, target_timerange: range(a, b),
    source_timerange: range(a, b), extra_material_refs: masked ? ['MASK'] : [], enable_video_mask: masked,
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 } });
  return {
    canvas_config: { width: 1080, height: 1920 },
    materials: {
      videos: [{ id: 'FACE', type: 'video', path: '/x/face.mp4', width: 1080, height: 1920 },
        { id: 'BROLL', type: 'video', path: '/x/screen_recording.mp4', width: 1080, height: 1920 },
        { id: 'PHOTO', type: 'photo', path: '/x/before.jpg', width: 1080, height: 1920 },
        { id: 'SCENE', type: 'video', path: '/x/scene.mov', width: 1080, height: 1920, capcutctl_mograph: { scene: true, template: 'opener' } }],
      common_mask: [mask], ...extra.materials,
    },
    tracks: [
      { type: 'video', flag: 0, name: 'under', segments: fills.map(([material, a, b, more = {}], i) => ({ id: `F${i}`, material_id: material,
        desc: material === 'BROLL' ? 'broll:demo' : '', target_timerange: range(a, b), source_timerange: range(0, b - a), ...more })) },
      { type: 'video', flag: 2, name: 'content', segments: [face('A', 0, 2, false), face('B', 2, 8, true), face('C', 8, 10, false)] },
      ...(extra.tracks || []),
    ],
  };
}

const check = (doc, id) => gateReport(doc).checks.find(c => c.id === id);

test('blank-picture: a flash of black FAILs, a longer gap is only named, and what is really shown counts', () => {
  const blank = change => { const doc = { ...draft('split'), duration: US(10) }; change(doc.tracks[1].segments, doc); return check(doc, 'blank-picture'); };
  assert.equal(blank(() => {}).ok, true);
  const flash = blank(([a]) => { a.target_timerange.duration = US(1.9); });
  assert.deepEqual([flash.ok, flash.level], [false, 'FAIL']);
  assert.match(flash.message, /at 1\.9–2s: a black flash/);
  const long = blank(([a]) => { a.target_timerange.duration = US(1); });
  assert.deepEqual([long.ok, long.level], [false, 'WARN'], 'a title on black can be wanted');
  assert.equal(blank(([a], doc) => { a.target_timerange.duration = US(1.9);
    doc.tracks[0].segments.push({ id: 'U', material_id: 'PHOTO', target_timerange: range(1, 3) }); }).ok, true, 'another track shows a picture');
  // The keyframes decide what is seen, not the opacity the clip was saved with.
  const fade = values => [{ property_type: 'KFTypeAlpha', keyframe_list: values.map((v, i) => ({ time_offset: US(i), values: [v] })) }];
  assert.equal(blank(([a]) => { a.clip.alpha = 0; a.common_keyframes = fade([0, 1]); }).ok, true, 'fades in');
  assert.equal(blank(([a]) => { a.common_keyframes = fade([0, 0]); }).ok, false, 'never shown');
});

test('the face is looked for where a viewer sees it: not on a track that is switched off, nor under a clip at opacity 0', () => {
  const caption = { id: 'T', material_id: 'T', target_timerange: range(1, 1.4), clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } } };
  const under = (track, clip = {}, faceVolume = 1) => {
    const doc = draft('full'), face = doc.tracks[1];
    for (const s of face.segments) s.volume = faceVolume;
    doc.materials.videos.push({ id: 'OLD', type: 'video', path: '/x/take.mp4', width: 1080, height: 1920 });
    doc.tracks.push({ type: 'video', name: 'old take', ...track, segments: [{ ...face.segments[0], id: 'O', material_id: 'OLD', desc: '', volume: 1, target_timerange: range(0, 10), source_timerange: range(0, 10), ...clip }] },
      { type: 'text', name: 'captions:x', segments: [caption] });
    const { level, ok } = check(doc, 'caption-face');
    return [level, ok];
  };
  const dark = { common_keyframes: [{ property_type: 'KFTypeAlpha', keyframe_list: [0, 10].map(t => ({ time_offset: US(t), values: [0] })) }] };
  assert.deepEqual(under({ visible: false }), ['FAIL', false], 'the caption is on the mouth');
  assert.deepEqual(under({}, dark), ['FAIL', false]);
  assert.deepEqual(under({}, dark, 0), ['FAIL', false], 'the dark clip carries the voice of the film');
});

test('without a face in the draft there is nothing to miss: proof is a note, and says so once', () => {
  const doc = draft('full');
  doc.tracks[1].segments.forEach(s => { s.material_id = 'BROLL'; s.desc = 'scene: the bill'; });
  const { level, message } = check(doc, 'proof');
  assert.deepEqual([level, check(doc, 'first-picture')], ['NOTE', undefined]);
  assert.match(message, /no face found/);
});

test('layout-filled: a split with nothing behind the face FAILs and names the stretch', () => {
  assert.deepEqual(splitGaps(draft('split')), [{ id: 'B', look: 'split-screen', t: 2, end: 8 }]);
  const row = check(draft('split'), 'layout-filled');
  assert.equal(row.ok, false);
  assert.equal(row.level, 'FAIL');
  assert.match(row.message, /1 split\/circle stretch\(es\) with nothing behind the face: 2–8s/);
});

test('layout-filled: B-roll, a photo or a mograph scene fills the split; a 0.1s seam is not a stretch', () => {
  assert.equal(check(draft('split', [['BROLL', 2, 8]]), 'layout-filled').ok, true);
  assert.equal(check(draft('split', [['PHOTO', 2, 8]]), 'layout-filled').ok, true);
  assert.equal(check(draft('split', [['SCENE', 2, 8]]), 'layout-filled').ok, true);
  assert.equal(check(draft('split', [['BROLL', 2, 7.9]]), 'layout-filled').ok, true, 'under minRun');
  assert.equal(check(draft('split', [['BROLL', 2, 8, { clip: { alpha: 0 } }]]), 'layout-filled').ok, false, 'alpha 0 fills nothing');
  assert.equal(check(draft('split', [['BROLL', 2, 8, { clip: { scale: { x: 0.2, y: 0.2 }, transform: { x: -0.7, y: -0.6 }, alpha: 1 } }]]), 'layout-filled').ok, false, 'a clip 216 px wide in the corner');
});

// 25 Dec 2026: the screen recordings of a short stood in the middle of the frame, behind the face, and
// the top third was black for 13 seconds. The check counted them as the picture of the split.
test('layout-filled: a recording that lies behind the face fills nothing; in the free part it does', () => {
  const at = (y, more = {}) => {
    const doc = draft('split', [['BROLL', 2, 8, { clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y }, alpha: 1 }, ...more }]]);
    Object.assign(doc.materials.videos[1], { width: 1728, height: 1024 });
    Object.assign(doc.materials.common_mask[0].config, { centerY: 1 / 3, rotation: 180 });   // the face keeps the lower two thirds
    return doc;
  };
  assert.deepEqual(splitGaps(at(0)), [{ id: 'B', look: 'split-screen', t: 2, end: 8 }], 'at y 640 to 1280, behind the face');
  assert.deepEqual(splitGaps(at(2 / 3)), [], 'in the top third');
  const above = at(-0.6);
  above.materials.common_mask[0].config.rotation = 0;                                          // the face keeps the top third
  assert.deepEqual(splitGaps(above), [], 'below a face that stands on top');
  // The line moves with the face: pushed down, it leaves the recording free.
  const pushed = at(0);
  pushed.tracks[1].segments[1].clip.transform.y = -0.7;
  assert.deepEqual(splitGaps(pushed), []);
});

test('a title on the first frame is the cover: it needs no sound, and the same style may come again', () => {
  const titles = (...at) => draft('full', [], { tracks: [{ type: 'video', name: 'graphics', segments: at.map((t, i) => ({ id: `G${i}`, material_id: 'TITLE',
    desc: `mograph:t${i}`, target_timerange: range(t, t + 1), source_timerange: range(0, 1), clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 } })) }] });
  const rows = doc => {
    doc.materials.videos.push({ id: 'TITLE', type: 'video', path: '/x/title.mov', width: 600, height: 200, capcutctl_mograph: { template: 'hook-title', box: { x: 240, y: 800, w: 600, h: 200 } } });
    return [check(doc, 'template-repeat'), check(doc, 'graphic-sfx')].map(c => c.ok ? 'ok' : c.message);
  };
  assert.deepEqual(rows(titles(0.1)), ['ok', 'ok']);
  assert.deepEqual(rows(titles(0, 2.7)), ['ok', 'graphics without a sound: hook-title@2.7s. Put one there: capcutctl sfx --project NAME --file SOUND.wav --cues 2.7']);
  assert.match(rows(titles(3, 5))[0], /same template within 10s: hook-title at 3s and 5s/);
});

test('graphic-sfx: his face in a circle over a film is no graphic, and his voice is no sound effect', () => {
  const doc = draft('full'), over = (id, desc, a, b) => ({ ...doc.tracks[1].segments[0], id, desc, material_id: 'OVER', target_timerange: range(a, b), source_timerange: range(0, b - a) });
  doc.materials.videos.push({ id: 'OVER', type: 'video', path: '/x/c2.mov', width: 1080, height: 1920 });
  doc.tracks.push({ type: 'video', name: 'Over', segments: [over('C', 'C2 his face', 2, 4)] });
  assert.equal(check(doc, 'graphic-sfx').ok, true);
  doc.tracks[2].segments.push(over('L', 'L5 code', 5, 7));
  doc.tracks.push({ type: 'audio', name: 'Voice', segments: [{ id: 'V', material_id: 'V', target_timerange: range(5, 7), source_timerange: range(0, 2), volume: 1 }] });
  assert.match(check(doc, 'graphic-sfx').message, /^graphics without a sound: overlay@5s\. Put one there: capcutctl sfx --project NAME --file SOUND\.wav --cues 5$/);
  const heard = (name, desc, a, b, more = {}) => { doc.tracks[4] = { type: 'audio', name, segments: [{ id: 'P', material_id: 'P', desc, target_timerange: range(a, b), source_timerange: range(0, b - a), volume: 1, ...more }] };
    return check(doc, 'graphic-sfx'); };
  assert.equal(heard('Music & SFX', 'pop', 5, 5.4).ok, true, 'a pop on a track that music shares');
  assert.equal(heard('Music', 'the bed', 0, 10).ok, false, 'music is no sound of this graphic');
  assert.deepEqual([heard('Effects', 'sfx: all of them in one file', 0, 9).ok, check(doc, 'graphic-sfx').message], [true, 'every graphic has a sound (1 inside one long effects file: listen)']);
  assert.equal(heard('Effects', 'sfx: all of them in one file', 0, 9, { volume: 0 }).ok, false);
  doc.tracks.length = 4;
  Object.assign(doc.tracks[2].segments[1], { material_id: 'SCENE', desc: 'mograph:opener' });
  assert.equal(check(doc, 'graphic-sfx').ok, true, 'a scene has its sound inside');
});

test('layout-filled: any video under the face fills the circle, whatever its name; our own plate does not', () => {
  const doc = draft('circle', [['BROLL', 2, 8, { desc: 'r3 url-type' }]]);
  doc.materials.videos[1].path = '/x/port__url-type.mov';
  assert.equal(check(doc, 'layout-filled').ok, true);
  doc.tracks[0].segments[0].desc = 'layout:room';
  assert.equal(check(doc, 'layout-filled').ok, false);
});

test('layout-filled: a circle that opens to the whole frame needs nothing behind it from then on', () => {
  const grow = (property, ...keys) => ({ property_type: property, keyframe_list: keys.map(([t, v]) => ({ time_offset: US(t), values: [v] })) });
  const doc = draft('circle'), face = doc.tracks[1].segments[1];
  face.common_keyframes = [grow('KFTypeScaleX', [2, 0.2], [2.2, 1.05]), grow('KFTypeCommonMaskSizeWidth', [2.2, 1], [2.4, 2.4])];
  assert.deepEqual(splitGaps(doc), []);
  face.common_keyframes[0] = grow('KFTypeScaleX', [2, 0.2], [4, 0.2], [4.2, 1.05]);
  const [gap] = splitGaps(doc);
  assert.ok(gap.t === 2 && gap.end > 4 && gap.end < 4.3, JSON.stringify(gap));
});

test('layout-filled: a circle with B-roll ending 2s early FAILs', () => {
  const gaps = splitGaps(draft('circle', [['BROLL', 2, 6]]));
  assert.deepEqual(gaps, [{ id: 'B', look: 'circle', t: 6, end: 8 }]);
  assert.equal(check(draft('circle', [['BROLL', 2, 6]]), 'layout-filled').ok, false);
});

// 25 Dec 2026: 17 drafts were stopped for "only the face" while a panel filled the top third. It rests outside the frame.
test('max-static: a panel that its keyframes bring in is something to look at, until they take it away', () => {
  const doc = draft('full'), key = (t, v) => ({ time_offset: US(t), values: [v] });
  doc.tracks[1].segments = [{ ...doc.tracks[1].segments[0], target_timerange: range(0, 12), source_timerange: range(0, 12) }];
  doc.materials.videos.push({ id: 'PANEL', type: 'video', path: '/x/panel.mp4', width: 1080, height: 960 });
  doc.tracks.push({ type: 'video', name: 'Panels', segments: [{ id: 'P', material_id: 'PANEL', desc: 'panel p1', target_timerange: range(0, 12), source_timerange: range(0, 12),
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 1.51 }, alpha: 1 }, common_keyframes: [{ property_type: 'KFTypePositionY', keyframe_list: [key(0, 0.5), key(12, 0.5)] }] }] });
  assert.equal(check(doc, 'max-static').level, 'NOTE', 'it may move: the draft cannot see it');
  doc.tracks[2].segments[0].common_keyframes[0].keyframe_list = [key(0, 1.51), key(12, 1.51)];
  assert.equal(check(doc, 'max-static').level, 'FAIL', 'it never comes in');
});

test('max-static lists every stretch over the limit, worst first', () => {
  assert.deepEqual(gapsOver([2, 9], 0, 12, 3), [{ gap: 7, from: 2, to: 9 }, { gap: 3, from: 9, to: 12 }].filter(g => g.gap > 3));
  const doc = draft('full');
  doc.tracks[1].segments = [{ ...doc.tracks[1].segments[0], target_timerange: range(0, 30), source_timerange: range(0, 30),
    extra_material_refs: [], enable_video_mask: false }];
  // Punches at 2s, 4s and 14s split 30s into 2–4 (under the limit), 4–14 (10s) and 14–30 (16s).
  doc.tracks[1].segments[0].common_keyframes = [{ property_type: 'KFTypeScaleX', keyframe_list: [
    { time_offset: US(2), values: [1] }, { time_offset: US(2.1), values: [1.1] },
    { time_offset: US(4), values: [1.1] }, { time_offset: US(4.1), values: [1.2] },
    { time_offset: US(14), values: [1.2] }, { time_offset: US(14.1), values: [1] }] }];
  const row = gateReport(doc).checks.find(c => c.id === 'max-static');
  assert.equal(row.ok, false);
  assert.ok(row.target < 10 && row.target >= 2, `the shipped maxStatic (${row.target}) sits between the stretches`);
  assert.deepEqual(row.stretches.map(s => [s.from, s.to]), [[14, 30], [4, 14]]);
  assert.equal(row.value, row.stretches[0].gap);
  assert.match(row.message, /2 stretch\(es\).*16s \(14–30s\).*10s \(4–14s\)/);
});

/** Plain clips on the main track: [material, from, to]. */
function lay(...clips) {
  const doc = draft('full'), plain = doc.tracks[1].segments[0];
  doc.tracks[1].segments = clips.map(([material, a, b], i) => ({ ...plain, id: `C${i}`, material_id: material,
    desc: material === 'FACE' ? 'face' : 'screen: demo', target_timerange: range(a, b), source_timerange: range(0, b - a) }));
  return doc;
}

test('hook and max-static: a face that stands still is a FAIL, a finished clip is a note, for the draft cannot see it move', () => {
  const scene = lay(['SCENE', 0, 5], ['FACE', 5, 12]);
  assert.deepEqual([check(scene, 'hook').level, check(scene, 'hook').ok, check(scene, 'hook').unseen], ['NOTE', false, true]);
  const both = check(scene, 'max-static');
  assert.deepEqual([both.level, both.unseen, both.stretches.map(s => [s.from, s.to])], ['FAIL', undefined, [[5, 12]]], 'only the face is named');
  assert.match(both.message, /^1 stretch\(es\) over 3s of only the face, or a photo that stands still: 7s \(5–12s\): add a punch or a graphic/);
  const face = lay(['FACE', 0, 2], ['SCENE', 2, 10], ['FACE', 10, 12]);
  assert.deepEqual([check(face, 'hook').level, check(face, 'hook').ok], ['FAIL', false], 'nothing moves on the face');
  assert.deepEqual([check(face, 'max-static').level, check(face, 'max-static').unseen], ['NOTE', true]);
  // A full-frame clip over the face is a picture, whatever its name. A title with a see-through file is not.
  const over = (path, desc = 'the call') => { const doc = lay(['FACE', 0, 12]); doc.materials.videos.push({ id: 'OVER', type: 'video', path, width: 1080, height: 1920 });
    doc.tracks.push({ type: 'video', name: 'Scenes', segments: [{ ...doc.tracks[1].segments[0], id: 'O', material_id: 'OVER', desc, target_timerange: range(2, 10) }] }); return doc; };
  assert.equal(check(over('/x/call.mp4'), 'max-static').level, 'NOTE');
  assert.equal(check(over('/x/title.mov'), 'max-static').level, 'FAIL');
  // A photo cannot move by itself. One that is animated, or that only stands small beside the face, is another thing.
  const photo = lay(['FACE', 0, 2], ['PHOTO', 2, 12]), picture = photo.tracks[1].segments[1], still = () => { const c = check(photo, 'max-static'); return [c.ok, c.level]; };
  assert.deepEqual(still(), [false, 'FAIL']);
  picture.common_keyframes = [{ property_type: 'KFTypeScaleX', keyframe_list: [0, 10].map(t => ({ time_offset: US(t), values: [1 + t / 24] })) }];
  assert.deepEqual(still(), [false, 'NOTE'], 'a slow zoom');
  const logo = over('/x/logo.png', 'panel: logo');
  Object.assign(logo.materials.videos.at(-1), { type: 'photo', width: 108, height: 108 });
  logo.tracks[2].segments[0].clip = { alpha: 1, scale: { x: 0.1, y: 0.1 }, transform: { x: 0, y: 0.5 } };
  assert.equal(check(logo, 'max-static').level, 'FAIL', 'a logo of 108 px is nothing to look at instead of the face');
  // Half a stretch of face is still too long.
  assert.equal(check(lay(['FACE', 0, 1], ['SCENE', 1, 2], ['FACE', 2, 12]), 'max-static').level, 'FAIL');
});

test('simultaneity counts each thing once: a shake, one camera over two clips, a graphic that scales in', () => {
  const keys = (...pairs) => [{ property_type: 'KFTypeScaleX', keyframe_list: pairs.map(([t, v]) => ({ time_offset: US(t), values: [v] })) }];
  const most = (...tracks) => {                      // one clip a track, from 0 to 12 s
    const doc = lay(['FACE', 0, 12]), [face] = doc.tracks[1].segments;
    face.common_keyframes = tracks[0];
    doc.tracks.push(...tracks.slice(1).map((common_keyframes, i) => ({ type: 'video', name: `over ${i}`, segments: [{ ...face, id: `O${i}`, material_id: 'BROLL', desc: 'screen: demo', common_keyframes }] })));
    return doc;
  };
  const count = doc => check(doc, 'simultaneity').value;
  assert.equal(count(most(keys([2, 1], [2.2, 1.005], [5, 1.005]))), 0, 'half a percent: nobody sees it');
  assert.equal(count(most(keys(...Array.from({ length: 20 }, (_, i) => [1 + i / 15, i % 2 ? 1.1 : 1])))), 1, 'a shake');
  const push = keys([2, 1], [3, 1.2]);
  assert.equal(count(most(push, push)), 1, 'face and screen move as one');
  assert.equal(count(most(push, keys([2.3, 1], [3.6, 1.2]))), 2);
  const title = most([]);
  title.materials.videos.push({ id: 'TITLE', type: 'video', path: '/x/title.mov', width: 600, height: 200, capcutctl_mograph: { template: 'hook-title' } });
  title.tracks.push({ type: 'video', name: 'graphics', segments: [{ ...title.tracks[1].segments[0], id: 'T', material_id: 'TITLE', desc: 'mograph:t', target_timerange: range(3, 6), source_timerange: range(0, 3),
    common_keyframes: keys([0, 0.8], [0.3, 1]) }] });
  assert.equal(count(title), 1, 'a graphic that scales in');
});

test('proof and first-picture: one cause, one row', () => {
  const ids = doc => gateReport(doc).checks.filter(c => !c.ok).map(c => c.id).filter(id => ['proof', 'first-picture'].includes(id));
  assert.deepEqual(ids(lay(['FACE', 0, 12])), ['proof']);
  assert.deepEqual(ids(lay(['SCENE', 0, 1], ['FACE', 1, 12])), ['first-picture'], 'proof for a moment, then only the face');
  assert.deepEqual(ids(lay(['SCENE', 0, 4], ['FACE', 4, 12])), []);
});

test('safe-zones: the place a graphic has now, on a tall canvas only, with the way out', () => {
  const at = (y, more = {}) => {
    const box = { x: 200, y, w: 600, h: 200 }, geo = placementFor(box);
    const doc = draft('full', [], { tracks: [{ type: 'video', name: 'mograph-1', segments: [{ id: 'M', material_id: 'GFX', desc: 'mograph:kw',
      target_timerange: range(1, 2), source_timerange: range(0, 1), clip: { alpha: 1, scale: { x: geo.scale, y: geo.scale }, transform: { x: geo.x, y: geo.y } } }] }] });
    doc.materials.videos.push({ id: 'GFX', type: 'video', path: '/x/gfx.mov', width: 600, height: 200,
      capcutctl_mograph: { template: 'keyword-super', box: { x: 200, y: 900, w: 600, h: 200 } } });
    return check(Object.assign(doc, more), 'safe-zones');
  };
  assert.equal(at(300).ok, true);
  assert.equal(at(255).ok, true, 'the empty edge of a graphic is not text');
  const row = at(200);
  assert.equal(row.ok, false, 'judged where it stands now, not where it was rendered');
  assert.match(row.message, /keyword-super at 1s in top-bar \(move it 90 px down\)/);
  assert.equal(at(200, { canvas_config: { width: 1920, height: 1080 } }).ok, true, 'no app covers a wide video');
});

test('safe-zones: the box of the end card is its letters: 23 of its 50 px under the text of the apps are seen', () => {
  const at = y => check(draft('full', [], { tracks: [{ type: 'text', name: 'endcard', segments: [{ id: 'E', material_id: 'END', desc: 'sig:endcard', target_timerange: range(7, 10),
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y } } }] }], materials: { texts: [{ id: 'END', type: 'text', content: JSON.stringify({ text: 'Follow' }) }] } }), 'safe-zones');
  assert.match(at(-0.56).message, /^endcard at 7s in /);
  assert.equal(at(-0.54).ok, true, '3 px hide nothing');
});

test('a graphic without a place on the timeline does not break the gate', () => {
  const doc = draft('full', [], { tracks: [{ type: 'video', name: 'mograph-1', segments: [{ id: 'M', material_id: 'GFX', desc: 'mograph:kw', source_timerange: range(0, 1) }] }] });
  doc.materials.videos.push({ id: 'GFX', type: 'video', path: '/x/gfx.mov', width: 600, height: 200, capcutctl_mograph: { template: 'keyword-super', box: { x: 200, y: 100, w: 600, h: 200 } } });
  assert.equal(gateReport(doc, { projectDir: tmpDir('gate-') }).checks.find(c => c.id === 'safe-zones').ok, false);
});

test('gateText: the verdict first, then what is wrong, never a list of what is fine', () => {
  const report = finaliseReport({ duration: 12, profile: 'house', project: 'My Edit', scope: 'Draft only.', metrics: null, checks: [
    { id: 'hook', level: 'FAIL', ok: true, message: 'first visual event at 0.4s' },
    { id: 'cuts', level: 'NOTE', ok: false, message: 'usual' },
    { id: 'length', level: 'WARN', ok: false, message: 'long' },
    { id: 'caption-face', level: 'FAIL', ok: false, message: 'on the face: capcutctl captions --reposition --project NAME' }] });
  const lines = gateText(report).split('\n');
  assert.equal(lines[0], 'gate: FAIL · 1 FAIL · 1 warning · 1 note · "My Edit" · 12s · profile house');
  assert.deepEqual(lines.slice(1, 4).map(l => l.trim().split(/ +/).slice(0, 2)), [['FAIL', 'caption-face'], ['warn', 'length'], ['note', 'cuts']]);
  assert.match(lines[1], /--project 'My Edit'$/, 'the command can be run as it stands');
  const odd = gateText({ ...report, project: 'It\'s $(id) "$&"\n' }).split('\n');
  assert.equal(odd[1].split('--project ')[1], `'It'\\''s $(id) "$&"`, 'a name is never a command');
  assert.ok(odd[0].includes(' "It\'s $(id) \\"$&\\"\\n" '), odd[0]);
  assert.ok(!gateText(report).includes('first visual event'), 'a row that is fine is counted, not listed');
  assert.match(lines[4], /1 rows? ok/);
});

test('mograph-import and unseen-layers are NOTEs, and an X-ray clears them', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const doc = draft('full', [], { tracks: [
    { type: 'video', name: 'mograph-1', segments: [{ id: 'M', material_id: 'GFX', desc: 'mograph:keyword-super', target_timerange: range(1, 2), source_timerange: range(0, 1) }] },
    { type: 'text', name: 'title', segments: [{ id: 'T', material_id: 'TXT', target_timerange: range(3, 4) }] },
  ], materials: { texts: [{ id: 'TXT', type: 'text' }] } });
  doc.materials.videos.push({ id: 'GFX', type: 'video', path: '/x/gfx.mov', capcutctl_mograph: { template: 'keyword-super', importVerified: false } });
  const report = gateReport(doc);
  for (const id of ['mograph-import', 'unseen-layers']) {
    assert.equal(report.checks.find(c => c.id === id).level, 'NOTE');
    assert.ok(report.noted.includes(id), `${id} is noted`);
    assert.ok(!report.warned.includes(id));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-xray-'));
  try {
    const draftPath = path.join(dir, 'draft_info.json'), cleared = age => {
      fs.writeFileSync(draftPath, '{}');
      fs.writeFileSync(path.join(dir, 'xray.json'), JSON.stringify({ verdicts: [], export: { mtime_ns: Date.now() * 1e6 - age * 1e9 }, draft: { project: dir, draft_path: draftPath } }));
      const { checks } = foldXray(gateReport(doc), dir, null);
      return ['mograph-import', 'unseen-layers'].map(id => checks.find(c => c.id === id)).map(c => c.ok && /seen in the export X-ray/.test(c.message));
    };
    assert.deepEqual(cleared(-60), [true, true]);
    assert.deepEqual(cleared(60), [false, false], 'this export is older than the draft');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

import { seamSilences } from '../src/gate.mjs';
import { opRipple } from '../src/ripple.mjs';

/**
 * Two A-roll clips of one take, cut at source 4.0 → 10.0. The energy index is loud (-20 dB)
 * except for `quiet` source windows (-60 dB).
 */
function seamDraft({ quiet = [[3.8, 4.0], [10.0, 10.3]], speed = 1, split = false } = {}) {
  const clip = (id, at, src, dur) => ({ id, material_id: 'FACE', desc: `scene ${id}`, extra_material_refs: [],
    target_timerange: range(at, at + dur / speed), source_timerange: range(src, src + dur),
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 } });
  const b = split ? clip('B', 4 / speed, 4, 4) : clip('B', 4 / speed, 10, 4);
  const doc = {
    id: 'SEAM', duration: US(8 / speed), canvas_config: { width: 1080, height: 1920 },
    materials: { videos: [{ id: 'FACE', type: 'video', path: '/x/face.mp4', width: 1080, height: 1920, duration: US(30) }] },
    tracks: [{ type: 'video', flag: 0, segments: [] }, { type: 'video', flag: 2, name: 'content', segments: [clip('A', 0, 0, 4), b] }],
  };
  const energy = { bin: 0.01, db: Array.from({ length: 3000 }, (_, i) => (quiet.some(([a, z]) => i / 100 >= a - 1e-9 && i / 100 < z - 1e-9) ? -60 : -20)) };
  return { doc, energyFor: () => energy };
}
const seamRow = ({ doc, energyFor }, pauses = []) => gateReport(doc, { energyFor, pauses }).checks.find(c => c.id === 'seam-silence');

test('seam-silence: 0.2s tail + 0.3s head is dead air, and the ripple it names clears it', () => {
  const fixture = seamDraft();
  const [finding] = seamSilences(fixture.doc, { energyFor: fixture.energyFor }).findings;
  assert.deepEqual({ t: finding.t, tail: finding.tail, head: finding.head }, { t: 4, tail: 0.2, head: 0.3 });
  assert.deepEqual(finding.ripple, { from: 3.9, to: 4.2 });
  const row = seamRow(fixture);
  assert.equal(row.ok, false);
  assert.equal(row.level, 'FAIL');
  assert.match(row.message, /ripple --from 3\.9 --to 4\.2/);
  opRipple(fixture.doc, finding.ripple);
  assert.equal(seamRow(fixture).ok, true, 'after the ripple: 0.1s each side');
});

test('seam-silence: a split in place is no seam, --pause covers a deliberate one, speed shrinks the run', () => {
  const split = seamDraft({ split: true, quiet: [[3.7, 4.3]] });
  assert.equal(seamSilences(split.doc, { energyFor: split.energyFor }).seams, 0);
  assert.equal(seamRow(split).ok, true);
  assert.equal(seamRow(seamDraft(), [4.1]).ok, true, 'a declared pause');
  const slow = seamDraft({ quiet: [[3.8, 4.0], [10.0, 10.4]] });
  assert.equal(seamRow(slow).ok, false, '0.4s head at 1x');
  const fast = seamDraft({ quiet: [[3.8, 4.0], [10.0, 10.4]], speed: 2 });
  const [f] = seamSilences(fast.doc, { energyFor: fast.energyFor }).findings.concat([null]);
  assert.equal(f, null, 'at 2x the 0.2 + 0.4s run plays as 0.3s');
});

test('seam-silence: a legacy layout:<name> tag on the face is still A-roll; plates are not', () => {
  const tagged = seamDraft();
  for (const s of tagged.doc.tracks[1].segments) s.desc = 'layout:split-screen';
  const result = seamSilences(tagged.doc, { energyFor: tagged.energyFor });
  assert.deepEqual([result.seams, result.findings.length], [1, 1]);
  const plate = seamDraft();
  plate.doc.tracks[1].segments[1].desc = 'layout:seam-bar';
  assert.equal(seamSilences(plate.doc, { energyFor: plate.energyFor }).seams, 0);
});

test('seam-silence: a muted clip has no silence, and the loud clips on both sides of it are not one seam', () => {
  const { doc, energyFor } = seamDraft();
  const [a, b] = doc.tracks[1].segments;
  doc.tracks[1].segments = [a, { ...b, id: 'MUTED', volume: 0 }, { ...b, id: 'C', target_timerange: range(8, 12), source_timerange: range(20, 24) }];
  assert.deepEqual(seamSilences(doc, { energyFor }), { seams: 0, findings: [], unchecked: [] });
  doc.tracks[1].segments[1].volume = 1;
  assert.equal(seamSilences(doc, { energyFor }).findings.length, 1, 'with its sound on, the dead air is found');
});

test('seam-silence: a sound effect over the seam fills it, a silent or a short one does not', () => {
  const withEffect = (from, to, more = {}) => {
    const fixture = seamDraft();   // silence from 3.8 to 4.3
    fixture.doc.tracks.push({ type: 'audio', name: 'sfx', segments: [{ id: 'WHOOSH', material_id: 'W', desc: 'whoosh', target_timerange: range(from, to),
      source_timerange: range(0, to - from), volume: 0.5, ...more }] });
    return seamRow(fixture);
  };
  assert.equal(withEffect(3.9, 4.2).ok, true, '0.1 s stays open on each side');
  for (const volume of [0, 0.01]) assert.equal(withEffect(3.9, 4.2, { volume }).ok, false, `nobody hears it at volume ${volume}`);
  assert.equal(withEffect(3.7, 3.82).ok, false, 'it ends before the pause');
  assert.equal(withEffect(3.8, 3.9).ok, true, '0.4 s in all, 0.3 s after the cut: under both limits');
});

test('seam-silence: no energy index is said, not passed over', () => {
  const row = seamRow({ doc: seamDraft().doc, energyFor: () => null });
  assert.equal(row.level, 'NOTE');
  assert.equal(row.ok, false);
  assert.match(row.message, /not checked: no energy index for face\.mp4/);
});

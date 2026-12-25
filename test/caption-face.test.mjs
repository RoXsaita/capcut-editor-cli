import assert from 'node:assert/strict';
import test from 'node:test';

import { captionsOnFace, foldXray } from '../src/gate.mjs';
import { faceClips } from '../src/polish.mjs';
import { loadProfile } from '../src/profile.mjs';

const face = (start, dur, y) => ({ id: `F${start}`, material_id: 'FACE', target_timerange: { start, duration: dur },
  source_timerange: { start, duration: dur }, clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y } } });
const cap = (start, y) => ({ id: `C${start}`, material_id: 'T', target_timerange: { start, duration: 400_000 },
  clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y } } });

function doc(caps) {
  return {
    materials: { videos: [{ id: 'FACE', type: 'video', width: 1080, height: 1920 }] },
    tracks: [
      { type: 'video', flag: 0, segments: [] },
      { type: 'video', flag: 2, name: 'content', segments: [face(0, 5_000_000, 0), face(5_000_000, 5_000_000, -0.52)] },
      { type: 'text', name: 'captions:x', segments: caps },
    ],
  };
}

test('caption-face flags centre captions on full face and face-half captions on a split', () => {
  const hits = captionsOnFace(doc([cap(1_000_000, 0), cap(6_000_000, -0.6)]));
  assert.deepEqual(hits.map(h => h.layout), ['full', 'split']);
});

test('caption-face passes position 20 on full face and the seam on a split', () => {
  assert.deepEqual(captionsOnFace(doc([cap(1_000_000, -0.6), cap(6_000_000, 0)])), []);
});

test('caption-face skips a face clip at alpha 0: a full-frame shot hides it', () => {
  const d = doc([cap(1_000_000, -0.36)]);
  d.tracks[1].segments[0].clip.alpha = 0;
  assert.deepEqual(captionsOnFace(d), []);
  d.tracks[1].segments[0].clip.alpha = 1;
  assert.equal(captionsOnFace(d).length, 1);
});

test('caption-face: a word close to the chin is a look, on the face is a FAIL, and without a face nothing was checked', () => {
  const row = d => gateReport(d).checks.find(c => c.id === 'caption-face');
  const level = d => { const r = row(d); return r.ok ? 'ok' : r.level; };
  assert.equal(level(doc([cap(1_000_000, -0.46)])), 'ok', 'position 27, the house line');
  assert.equal(level(doc([cap(1_000_000, -0.35)])), 'WARN', 'centre y 1296: at the chin or on the collar, it depends on the video');
  assert.match(row(doc([cap(1_000_000, -0.35)])).message, /1 caption\(s\) close to the chin, look at the frame, first at 1s/);
  assert.equal(level(doc([cap(1_000_000, -0.35), cap(2_000_000, -0.2)])), 'FAIL', 'centre y 1152: on the mouth');
  assert.match(row(doc([cap(1_000_000, -0.35), cap(2_000_000, -0.2)])).message, /1 caption\(s\) on the face, first at 2s/);
  const faceless = doc([cap(1_000_000, 0)]);
  faceless.materials.videos[0].path = '/x/call.mp4';
  for (const s of faceless.tracks[1].segments) s.desc = 'scene: the call';
  assert.equal(level(faceless), 'NOTE');
  assert.match(row(faceless).message, /not checked: no face found in the draft/);
});

test('caption-face finds the face on a track with gaps, where full-frame scenes take it away', () => {
  const film = caps => {
    const d = doc(caps), clip = (id, start, dur, desc) => ({ ...face(start, dur, 0), id, desc });
    d.materials.videos.push({ id: 'SCENE', type: 'video', path: '/x/scene.mov', width: 1080, height: 1920 });
    d.tracks[1].segments = [clip('F1', 2_000_000, 2_000_000, 'face l1'), clip('F2', 6_000_000, 4_000_000, 'face l2')];
    d.tracks.splice(2, 0, { type: 'video', name: 'Scenes', segments: [clip('S1', 0, 2_000_000, 'scene a'), clip('S2', 4_000_000, 2_000_000, 'scene b')].map(s => ({ ...s, material_id: 'SCENE' })) });
    return d;
  };
  assert.deepEqual(captionsOnFace(film([cap(3_000_000, 0), cap(5_000_000, 0)])).map(h => h.t), [3], 'on the face at 3 s, on a scene at 5 s');
  assert.deepEqual(captionsOnFace(film([cap(3_000_000, -0.46)])), []);
});

test('caption-face: a full-frame clip over the face hides it, whatever its name; what can be looked through or past does not', () => {
  const under = (path, { scale = 1, alpha = 1, rotation = 0, mask = false, track = {}, media = {}, look = {}, ...more } = {}) => {
    const d = doc([cap(1_000_000, 0)]);
    d.materials.videos.push({ id: 'OVER', type: 'video', path, width: 1080, height: 1920, ...media });
    for (const [kind, material] of Object.entries(look)) d.materials[kind] = [{ id: 'LOOK', ...material }];
    if (mask) d.materials.common_mask = [{ id: 'MASK', type: 'mask', name: 'Split', resource_type: 'line', config: {} }];
    d.tracks.splice(2, 0, { type: 'video', ...track, segments: [{ ...face(0, 3_000_000, 0), id: 'O', material_id: 'OVER', desc: 'hook: it works while you sleep',
      extra_material_refs: ['MASK', 'LOOK'], enable_video_mask: true, clip: { alpha, rotation, scale: { x: scale, y: scale }, transform: { x: 0, y: 0 } }, ...more }] });
    return captionsOnFace(d).length;
  };
  assert.equal(under('/x/hook.mp4'), 0, 'CapCut leaves the mask switch on; without a mask it cuts nothing');
  assert.equal(under('/x/hook.mp4', { mask: true }), 1, 'a mask shows only a part of it');
  assert.equal(under('/x/title.mov'), 1);
  assert.equal(under('/x/call.mov', { desc: 'screen: the call' }), 0, 'a clip that is named a recording is not see-through');
  assert.equal(under('/x/hook.mp4', { scale: 0.5 }), 1);
  assert.equal(under('/x/hook.mp4', { alpha: 0.5 }), 1, 'half see-through');
  assert.equal(under('/x/hook.mp4', { visible: false }), 1, 'switched off');
  assert.equal(under('/x/hook.mp4', { track: { hidden: true } }), 1, 'its track is switched off');
  assert.equal(under('/x/twin-2.mp4', { desc: '' }), 1, 'another take of the face hides no face');
  // A light leak lay over the whole film, and the captions on the mouth passed.
  assert.equal(under('/x/leak.mp4', { look: { effects: { type: 'mix_mode', name: 'Screen', value: 1 } } }), 1, 'a blend mode');
  assert.equal(under('/x/hook.mp4', { look: { effects: { type: 'filter' } } }), 0, 'a filter only changes the colours');
  assert.equal(under('/x/hook.mp4', { look: { chromas: { type: 'chroma', color: '#00ff00' } } }), 1, 'a chroma key');
  assert.equal(under('/x/hook.mp4', { media: { matting: { flag: 3 } } }), 1, 'its background is taken out');
  assert.equal(under('/x/hook.mp4', { media: { matting: { flag: 0 } } }), 0);
  const crop = (left, top, right, bottom) => ({ media: { crop: { upper_left_x: left, upper_left_y: top, upper_right_x: right, upper_right_y: top, lower_left_x: left, lower_left_y: bottom, lower_right_x: right, lower_right_y: bottom } } });
  assert.deepEqual([crop(0, 0.4, 1, 1), crop(0, 0, 1, 0.6), crop(0.4, 0, 1, 1), crop(0, 0, 0.6, 1), crop(0, 0, 1, 0.9999999999999997)].map(c => under('/x/hook.mp4', c)), [1, 1, 1, 1, 0], 'cut on one side');
  assert.deepEqual([90, -12, 0.3, 180].map(rotation => under('/x/hook.mp4', { rotation })), [1, 1, 0, 0], 'turned');
  const turn = (...values) => ({ common_keyframes: [{ property_type: 'KFTypeRotation', keyframe_list: values.map((v, i) => ({ time_offset: i * 1_000_000, values: [v] })) }] });
  assert.deepEqual([turn(0, 20, 0), turn(20, 0, 0)].map(keys => under('/x/hook.mp4', keys)), [1, 0], 'the turn at the moment of the word counts');
});

test('the face: a label settles it, a file name hints, and without both it is every long take that is no scene', () => {
  const faces = (...clips) => {
    const segments = clips.map(([file, seconds, desc = ''], i) => ({ id: i, material_id: file, desc, target_timerange: { start: 0, duration: seconds * 1e6 } }));
    return [...faceClips({ materials: { videos: clips.map(([file]) => ({ id: file, type: file.endsWith('.jpg') ? 'photo' : 'video', path: `/x/${file}` })) } }, { track: { segments } })].map(s => s.id);
  };
  assert.deepEqual(faces(['a.mp4', 9], ['b.mp4', 1, 'face l1'], ['a.mp4', 9]), [1]);
  assert.deepEqual(faces(['a.mp4', 2], ['twin.mp4', 9], ['a.mp4', 2]), [1]);
  assert.deepEqual(faces(['a.mp4', 9], ['face-id-demo.mp4', 2], ['a.mp4', 9]), [0, 1, 2], 'a name is no reason to leave out who talks most');
  assert.deepEqual(faces(['l1.mp4', 5], ['l2.mp4', 3], ['pen.mp4', 1], ['l3.mp4', 4]), [0, 1, 3], 'a head that was filmed line by line');
  assert.deepEqual(faces(['a.mp4', 9, 'scene: the call'], ['b.mp4', 5, 'scene: the bill']), [], 'scenes alone have no face');
  assert.deepEqual(faces(['a.jpg', 9], ['b.mp4', 5]), [1], 'a photo does not talk');
  assert.deepEqual(faces(['a.mp4', 9], ['room.mp4', 20, 'B-roll: hands over the face']), [0], 'a label that says recording');
  assert.deepEqual(faces(['a.mp4', 9, 'scene 1'], ['b.mp4', 2, 'scene: the bill'], ['a.mp4', 4, 'scene 12']), [0, 2], '`new` and `cut` number their clips: that is no name');
  for (const file of ['Screen Recording 2026-12-15 at 10.00.00.mov', 'Screen_Recording_20261215_100000.mp4', 'Screencast from 15-12-2026.webm', 'screen-20261215-100000.mp4', 'RPReplay_Final1765789200.MP4', 'Screen Recording of a face lock.mov']) {
    assert.deepEqual(faces(['IMG_1.MOV', 10], [file, 24]), [0], `${file} runs longer, but it is no face`);
  }
  assert.deepEqual(faces(['IMG_1.MOV', 10], ['Screen Recording 1.mov', 4, 'face: a video call']), [1], 'a label settles that too');
});

test('face-label: a clip that may be the face is named, with the way out, and a label settles it', () => {
  const [head, over] = [['IMG_1.MOV', 0, 10], ['IMG_2.mp4', 0, 6]];
  const row = (main, above = [], words = [1, 5]) => {
    const clip = ([file, a, b, desc = '', more = {}], i) => ({ ...face(a * 1e6, (b - a) * 1e6, 0), id: `${file}${i}`, material_id: file, desc, ...more }), files = [...new Set([...main, ...above].map(([file]) => file))];
    const report = gateReport({ materials: { videos: files.map(file => ({ id: file, type: file.endsWith('.jpg') ? 'photo' : 'video', path: `/x/${file}`, width: 1080, height: 1920 })) },
      tracks: [{ type: 'video', name: 'content', segments: main.map(clip) }, { type: 'video', name: 'over', segments: above.map(clip) }, { type: 'text', name: 'captions:x', segments: words.map(t => cap(t * 1e6, 0)) }] });
    const [label, onFace] = ['face-label', 'caption-face'].map(id => report.checks.find(c => c.id === id));
    return [label.ok ? 'ok' : label.level, onFace.ok ? 'ok' : onFace.level, label.message];
  };
  // The screen film runs longer than the head, and nothing says which is which.
  const [level, , message] = row([head, ['demo.mp4', 10, 34]]);
  assert.equal(level, 'WARN');
  assert.match(message, /^"IMG_1\.MOV" at 0s: the talking head\?.*Taken as the face: "demo\.mp4"\. Name every clip of the talking head "face …".*capcutctl scenes; spec op segment\.patch/);
  assert.deepEqual(row([[...head, 'face'], ['demo.mp4', 10, 34]]).slice(0, 2), ['ok', 'FAIL']);
  assert.deepEqual(row([head, ['demo.mp4', 10, 34, 'scene: the app']]).slice(0, 2), ['ok', 'FAIL']);
  assert.deepEqual(row([head, ['Screen Recording 1.mov', 10, 34]]).slice(0, 2), ['ok', 'FAIL']);
  const lines = Array.from({ length: 6 }, (_, i) => [`l${i}.mp4`, i, i + 1]);
  assert.match(row([...lines, ['demo.mp4', 6, 34]])[2], /^"l0\.mp4" at 0s, "l1\.mp4" at 1s, "l2\.mp4" at 2s, "l3\.mp4" at 3s, \+2 more: /);
  // A second take over the first one hides it: the words on that mouth passed without a word.
  assert.deepEqual(row([head], [over]).slice(0, 2), ['WARN', 'ok']);
  assert.match(row([head], [over])[2], /^"IMG_2\.mp4" at 0s: /);
  assert.deepEqual(row([head], [[...over, 'face l2']]).slice(0, 2), ['ok', 'FAIL']);
  assert.deepEqual(row([head], [[...over, 'scene: the app']]).slice(0, 2), ['ok', 'ok']);
  assert.deepEqual([row([head], [['Screen Recording 1.mov', 0, 6]]), row([head], [['bill.jpg', 0, 6]])].map(r => r.slice(0, 2)), [['ok', 'ok'], ['ok', 'ok']], 'no head in these');
  assert.deepEqual(row([head], [[...over, '', { clip: { scale: { x: 0.4, y: 0.4 }, transform: { x: 0, y: 0.6 } } }]]).slice(0, 2), ['ok', 'FAIL'], 'a small film hides no face');
  assert.deepEqual(row([head], [['IMG_2.mp4', 12, 18]]).slice(0, 2), ['ok', 'FAIL'], 'parked behind the film');
  // An opening clip at double speed and a scene card in slow motion were named on real drafts.
  const at = speed => [row([[...head, '', { speed }], ['demo.mp4', 10, 34]])[0], row([head], [[...over, '', { speed }]])[0]];
  assert.deepEqual([0.8, 1, 1.2, 2].map(at), [['ok', 'ok'], ['WARN', 'WARN'], ['WARN', 'WARN'], ['ok', 'ok']], 'nobody speaks in slow motion or at double speed');
  assert.equal(row([head], [over, ['IMG_2.mp4', 6, 8, '', { speed: 5 }]])[0], 'ok', 'a recording runs fast somewhere');
  assert.match(row([head, ['demo.mp4', 10, 34]], [['IMG_1.MOV', 14, 16], ['IMG_2.mp4', 20, 22], ['IMG_2.mp4', 12, 14]])[2], /^"IMG_1\.MOV" at 0s, "IMG_2\.mp4" at 12s: /, 'every file once, where it comes first');
  // The file of the face once more is the face, but a label can say that it shows something else.
  const twice = desc => row([['IMG_1.mp4', 0, 10]], [['IMG_1.mp4', 0, 6, desc]]).slice(0, 2);
  assert.deepEqual([twice(''), twice('scene: the app')], [['ok', 'FAIL'], ['ok', 'ok']]);
});

test('caption-face reads the frame at the moment of the word: a zoom moves the chin, and a seam bar slides in', () => {
  const keys = (property, ...pairs) => ({ property_type: property, keyframe_list: pairs.map(([t, v]) => ({ time_offset: t * 1e6, values: [v] })) });
  const zoom = doc([cap(1_000_000, -0.46), cap(4_000_000, -0.46)]);
  zoom.tracks[1].segments[0].common_keyframes = [keys('KFTypeScaleX', [2, 1], [3, 1.5])];
  assert.deepEqual(captionsOnFace(zoom).map(h => [h.t, h.near]), [[4, undefined]], 'the chin came down to the caption');
  const fast = doc([cap(500_000, -0.46), cap(2_000_000, -0.46)]);
  Object.assign(fast.tracks[1].segments[0], { speed: 2, source_timerange: { start: 0, duration: 10_000_000 }, common_keyframes: [keys('KFTypeScaleX', [2, 1], [3, 1.5])] });
  assert.deepEqual(captionsOnFace(fast).map(h => h.t), [2], 'a key stands in source time: at double speed this zoom is over after 1.5 s');
  // The bar rests above the frame and slides to y 640. The caption rides it, and the face begins under it.
  const split = doc([cap(6_000_000, 0.334)]);
  split.tracks[1].segments[1].clip.transform.y = -0.12;
  split.materials.videos.push({ id: 'BAR', type: 'photo', path: '/x/bar.png', width: 1080, height: 12 });
  split.tracks.splice(2, 0, { type: 'video', name: 'Seam', segments: [{ ...face(5_000_000, 5_000_000, 1.01), id: 'BAR', material_id: 'BAR', desc: 'seam between the two screens',
    source_timerange: { start: 0, duration: 5_000_000 }, common_keyframes: [keys('KFTypePositionY', [0, 1.01], [0.3, 0.35])] }] });
  assert.deepEqual(captionsOnFace(split), []);
  split.tracks[1].segments[1].clip.transform.y = -0.04;
  assert.deepEqual(captionsOnFace(split), [], 'a face that slides down on keyframes rests near the middle');
  split.tracks[3].segments[0].clip.transform.y = 0.2;
  assert.equal(captionsOnFace(split).length, 1, 'a word under the bar is on the face');
  split.tracks[3].segments[0].clip.transform.y = -0.6;
  assert.deepEqual(captionsOnFace(split), [], 'under the chin it is clear, in a split too');
  split.tracks[2].segments[0].common_keyframes = [];
  split.tracks[3].segments[0].clip.transform.y = 0.84;
  assert.deepEqual(captionsOnFace(split), [], 'a bar that waits above the frame splits nothing: this word is over the head');
});

import { graphicEvents } from '../src/gate.mjs';

// A caption layer nobody named captions:*: CapCut's own auto-captions (subtitle text) or a
// track named plain "captions" (the older SRT op).
function looseCaptions(track, materials = []) {
  const d = doc([]);
  d.tracks[2] = track;
  d.materials.texts = materials;
  return d;
}

test('caption-face and graphicEvents agree on what a caption track is', () => {
  const subtitle = looseCaptions({ type: 'text', segments: [{ ...cap(1_000_000, 0), material_id: 'SUB' }] },
    [{ id: 'SUB', type: 'subtitle' }]);
  assert.equal(captionsOnFace(subtitle).length, 1, 'an unnamed subtitle track over a full face is a hit');
  assert.equal(graphicEvents(subtitle).length, 0, 'and it is not a graphic entrance');
  const named = looseCaptions({ type: 'text', name: 'captions', segments: [cap(1_000_000, 0)] });
  assert.equal(captionsOnFace(named).length, 1);
  assert.equal(graphicEvents(named).length, 0);
});

test('caption-face reads a circle face as a circle: clear of the avatar passes, on it fails', () => {
  const circle = caps => ({
    materials: { videos: [{ id: 'FACE', type: 'video', width: 1080, height: 1920 }],
      common_mask: [{ id: 'MASK', type: 'mask', name: 'Circle', resource_type: 'circle', config: { width: 1.0032, height: 0.5618 } }] },
    tracks: [
      { type: 'video', flag: 0, segments: [] },
      { type: 'video', flag: 2, name: 'content', segments: [{ ...face(0, 10_000_000, 0.669), extra_material_refs: ['MASK'],
        clip: { scale: { x: 0.19, y: 0.19 }, transform: { x: -0.556, y: 0.669 } } }] },
      { type: 'text', name: 'captions:x', segments: caps },
    ],
  });
  assert.deepEqual(captionsOnFace(circle([cap(1_000_000, 0.1)])), [], 'a caption under the avatar is clear');
  assert.deepEqual(captionsOnFace(circle([cap(1_000_000, 0.67)])), [], 'beside the avatar, at its height, is clear too');
  const over = cap(1_000_000, 0.67);
  over.clip.transform.x = -0.5;
  const hits = captionsOnFace(circle([over]));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].layout, 'circle');
  assert.ok(hits[0].box.y0 < 318 && hits[0].box.y1 > 318);
});

import { openingSnaps } from '../src/gate.mjs';

const shot = (keys) => ({ materials: { videos: [] }, tracks: [{ type: 'video', name: 'screen', segments: [{
  id: 'S', material_id: 'M', target_timerange: { start: 10_000_000, duration: 2_000_000 },
  source_timerange: { start: 2_000_000, duration: 2_000_000 },
  common_keyframes: [{ property_type: 'KFTypeScaleX', keyframe_list: keys.map(([t, v]) => ({ time_offset: t, values: [v] })) }] }] }] });

test('opening-snap flags a snap re-frame in the first 0.6s, not a slow push or a later punch', () => {
  assert.equal(openingSnaps(shot([[2_300_000, 2], [2_330_000, 1.83]])).length, 1);
  assert.equal(openingSnaps(shot([[2_300_000, 2], [2_900_000, 2.1]])).length, 0);
  assert.equal(openingSnaps(shot([[3_000_000, 2], [3_030_000, 1.83]])).length, 0);
});

import { cameraMoves, gateReport, moveLegs } from '../src/gate.mjs';

const at = s => Math.round(s * 1e6);

test('opening-snap sees a snap keyed at the first frame or from before the window', () => {
  assert.equal(openingSnaps(shot([[at(2.0), 2], [at(2.1), 1.83]])).length, 1, 'keyed at the first frame');
  assert.equal(openingSnaps(shot([[at(1.95), 2], [at(2.1), 1.83]])).length, 1, 'keyed before the cut, landing after it');
  assert.equal(openingSnaps(shot([[at(1.95), 2], [at(2.1), 1.83]]))[0].t, 10, 'reported at the cut');
  assert.equal(openingSnaps(shot([[at(1.0), 1], [at(3.0), 1.2]])).length, 0, 'a slow push');
  assert.equal(openingSnaps(shot([[at(1.8), 2], [at(1.9), 1.83]])).length, 0, 'a snap over before the first frame');
  assert.equal(openingSnaps(shot([[at(2.0), 1.2], [at(2.23), 1]])).length, 0, 'the 0.23s default ramp at the cut');
});

test('opening-snap: a hit and a way out are meant, and nobody sees a step of a quarter percent', () => {
  assert.equal(openingSnaps(shot([[at(2.3), 2], [at(2.333), 1.83], [at(2.367), 1.95]])).length, 0, 'it goes on moving: a hit');
  assert.equal(openingSnaps(shot([[at(2.3), 2], [at(2.333), 2.005]])).length, 0);
  const leaves = shot([[at(2.3), 1], [at(2.4), 1.4]]);
  assert.equal(openingSnaps(leaves).length, 1);
  const [clip] = leaves.tracks[0].segments;
  clip.target_timerange.duration = clip.source_timerange.duration = at(0.45);
  assert.equal(openingSnaps(leaves).length, 0, 'the clip ends with this move');
});

test('a per-frame ramp is one move; a snap followed by dense drift is still a snap', () => {
  const ramp = Array.from({ length: 30 }, (_, i) => [at(2.0 + i / 30), 1 + 0.01 * i]);
  const doc = shot(ramp);
  assert.equal(moveLegs(doc.tracks[0].segments[0]).length, 1);
  assert.equal(cameraMoves(doc).length, 1);
  assert.equal(openingSnaps(doc).length, 0);
  doc.tracks[0].segments[0].target_timerange.start = 0;    // a principal from 0 so the gate runs
  assert.equal(gateReport(doc).checks.find(c => c.id === 'simultaneity').value, 1);
  const drift = [[at(2.0), 2], [at(2.1), 1.83], ...Array.from({ length: 20 }, (_, i) => [at(2.1 + (i + 1) / 30), 1.83 - 0.001 * (i + 1)])];
  assert.equal(openingSnaps(shot(drift)).length, 1);
  assert.equal(cameraMoves(shot(drift)).length, 2);
});

import { opCaptionsReposition } from '../src/captions.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A split face that shrinks to the corner circle in 0.4s and grows back, as two real edits do it.
function morph(caps, { sourceStart = 20_000_000 } = {}) {
  const key = (t, v) => ({ time_offset: sourceStart + t, values: [v], curveType: 'Line' });
  const path = (split, circle) => [key(0, split), key(400_000, circle), key(3_600_000, circle), key(4_000_000, split)];
  return {
    materials: { videos: [{ id: 'FACE', type: 'video', width: 1080, height: 1920 }],
      common_mask: [{ id: 'MASK', type: 'mask', name: 'Circle', resource_type: 'circle', config: { width: 1.0032, height: 0.5618 } }],
      texts: caps.map(c => ({ id: c.material_id, content: JSON.stringify({ text: 'كلمة' }) })) },
    tracks: [
      { type: 'video', flag: 0, segments: [] },
      { type: 'video', flag: 2, name: 'content', segments: [{ ...face(0, 4_000_000, 0.669), extra_material_refs: ['MASK'],
        source_timerange: { start: sourceStart, duration: 4_000_000 },
        clip: { scale: { x: 0.19, y: 0.19 }, transform: { x: -0.556, y: 0.669 } },
        common_keyframes: [['KFTypeScaleX', 1, 0.19], ['KFTypeScaleY', 1, 0.19], ['KFTypePositionX', 0, -0.556], ['KFTypePositionY', -0.521, 0.669]]
          .map(([property_type, a, b]) => ({ property_type, keyframe_list: path(a, b) })) }] },
      { type: 'text', name: 'captions:x', segments: caps },
    ],
  };
}
const word = (start, duration, y = 0) => ({ ...cap(start, y), material_id: `W${start}`, target_timerange: { start, duration } });

test('caption-face sees a circle face shrink and grow over a word', () => {
  const hits = captionsOnFace(morph([word(0, 800_000), word(1_500_000, 500_000), word(3_300_000, 700_000)]));
  assert.deepEqual(hits.map(h => h.layout), ['circle-move', 'circle-move'], 'the word under the resting circle is clear');
  assert.ok(hits[0].t >= 0.03 && hits[0].until <= 0.3, JSON.stringify(hits[0]));
  assert.ok(hits[1].t >= 3.7 && hits[1].until <= 4, JSON.stringify(hits[1]));
});

test('captions reposition --clamp shows the word after the circle shrinks and before it grows', () => {
  const d = morph([word(0, 800_000), word(3_300_000, 700_000)]);
  const reported = opCaptionsReposition(structuredClone(d));
  assert.equal(reported.changed, 0);
  assert.deepEqual(reported.underMove.map(x => x.clampable), [true, true]);
  const out = opCaptionsReposition(d, { clamp: true });
  assert.deepEqual(out.trimmed.map(x => x.kept), ['after', 'before']);
  const [first, last] = d.tracks[2].segments.map(x => x.target_timerange);
  assert.equal(first.start + first.duration, 800_000, 'the end stays');
  assert.equal(last.start, 3_300_000, 'the start stays');
  assert.deepEqual(captionsOnFace(d), []);
});

test('captions reposition --clamp reports a word too short to trim when every safe line is under the face', () => {
  const d = morph([word(33_333, 250_000)]);
  const out = opCaptionsReposition(d, { clamp: true });
  // The free line used to be position 20, which is under the platforms' own text.
  assert.deepEqual(out.moved, []);
  assert.equal(out.underMove.length, 1);
  const stuck = morph([{ ...word(0, 130_000, -0.6), clip: { scale: { x: 3, y: 3 }, transform: { x: 0, y: -0.6 } } }]);
  const left = opCaptionsReposition(stuck, { clamp: true });
  assert.equal(left.changed, 0);
  assert.equal(left.underMove[0].clampable, false);
});

test('after an export whose faces were seen, only a circle that moves over a word is still judged from the draft', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caption-face-'));
  const row = report => report.checks.find(c => c.id === 'caption-face');
  const saved = path.join(dir, 'draft_info.json'), madeAt = age => Date.now() * 1e6 - age * 1e9;
  const fold = (d, { faces = [[300, 400, 400, 400]], verdict = 'PASS', ...more } = {}) => {
    fs.writeFileSync(saved, '{}');
    fs.writeFileSync(path.join(dir, 'xray.json'), JSON.stringify({ export: { mtime_ns: madeAt(-60) }, draft: { project: dir, draft_path: saved }, fps: 30, video: { static: [] },
      info: { video: { width: 1080, height: 1920, avg_frame_rate: '30/1' }, format: { duration: '10' } }, audio: { present: false },
      text: { captions: [{ faces }] }, verdicts: [{ property: 'layout.caption_over_face', verdict, detail: '' }], ...more }));
    return row(foldXray(gateReport(d), dir, null, { profile: loadProfile(), draft: d }));
  };
  const resting = doc([cap(1_000_000, 0)]);
  assert.equal(row(gateReport(resting)).ok, false, 'the draft alone takes the middle of the frame for the face');
  assert.equal(fold(resting).ok, true, fold(resting).message);
  assert.match(fold(resting).message, /in the export/);
  assert.equal(fold(resting, { faces: [] }).ok, false, 'no face was found on any frame: the guess stays');
  for (const verdict of ['NOT CHECKED', 'UNKNOWN']) assert.equal(fold(resting, { verdict }).ok, false, verdict);
  assert.equal(fold(resting, { export: { mtime_ns: madeAt(60) } }).ok, false, 'the draft was saved after this export: it shows another edit');
  assert.equal(fold(resting, { draft: null }).ok, false, 'an X-ray that is tied to no draft settles nothing');
  const moving = fold(morph([word(0, 800_000)]));
  assert.equal(moving.ok, false, 'five looks a second can miss a face that passes');
  assert.match(moving.message, /circle-move/);
  fs.rmSync(dir, { recursive: true, force: true });
});

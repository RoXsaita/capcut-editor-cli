import test from 'node:test';
import assert from 'node:assert/strict';
import { opScaleKeyframe, cameraValue } from '../src/add.mjs';
import { planScreenMotion } from '../src/screen-camera.mjs';

const U = x => Math.round(x * 1e6);
const clip = (id, extra = {}) => ({ id, material_id: 'video', extra_material_refs: [],
  source_timerange: { start: U(90), duration: U(20) },
  target_timerange: { start: 0, duration: U(10) },
  clip: { scale: { x: 1.4, y: 1.4 }, transform: { x: .1, y: -.2 }, alpha: 1 }, ...extra });
const doc = segment => ({ canvas_config: { width: 1080, height: 1920 },
  materials: { videos: [{ id: 'video', width: 1920, height: 1080 }], common_mask: [] },
  tracks: [{ type: 'video', flag: 2, segments: [segment] }] });
const channel = (property, entries) => ({ property_type: property,
  keyframe_list: entries.map(([t,v]) => ({ time_offset: U(t), values: [v], curveType: 'Line' })) });
const value = (s, p, t, fallback = 0) => cameraValue(s, p, U(t), fallback);

test('camera preserves alpha and distant moves, uses current scale, and returns at source speed', () => {
  const s = clip('face');
  const alpha = channel('KFTypeAlpha', [[90, 1], [110, .8]]);
  s.common_keyframes = [alpha, channel('KFTypeScaleX', [[90,1.4], [94,1.4], [108,1.7], [110,1.7]])];
  const result = opScaleKeyframe(doc(s), { selector: { id: s.id }, at: 2, ramp: .25, hold: 1 });
  assert.equal(result.from, 1.4);
  assert.ok(Math.abs(result.to - 1.61) < 1e-9);
  assert.deepEqual(s.common_keyframes.find(k => k.property_type === 'KFTypeAlpha'), alpha);
  assert.equal(value(s,'KFTypeScaleX',97),1.4);
  assert.equal(value(s,'KFTypeScaleX',108),1.7);
  const before = structuredClone(s);
  assert.throws(() => opScaleKeyframe(doc(s), { selector:{id:s.id}, at:9, hold:2 }), { code:'MOTION_TOO_SHORT' });
  assert.deepEqual(s,before);
  opScaleKeyframe(doc(s), { selector:{id:s.id}, clear:true });
  assert.deepEqual(s.common_keyframes,[alpha]);
});

test('focus keeps the split seam fixed throughout the push and return', () => {
  const s = clip('screen', { extra_material_refs: ['mask'], enable_video_mask: true });
  const d = doc(s);
  d.materials.common_mask.push({ id:'mask', resource_type:'line', config:{rotation:0, centerY:.4} });
  const seam = (scale,ty) => 960 - ty*960 + (324-540)*.5625*scale;
  const initial = seam(1.4,-.2);
  opScaleKeyframe(d, { selector:{id:s.id}, at:1, focus:[600,60,300,200], hold:1 });
  // The seam is linear in (scale, ty), so it stays put between keys exactly when both channels
  // traverse on ONE progress curve. `cameraValue` refuses to interpolate an eased curve (it will
  // not fake CapCut's bezier), so check the two facts that imply the invariant instead: the seam
  // is fixed AT every key, and scale and position share the same times, curve and handle shape.
  const channelOf = p => s.common_keyframes.find(k => k.property_type === p).keyframe_list;
  const sx = channelOf('KFTypeScaleX'), py = channelOf('KFTypePositionY');
  assert.equal(sx.length, py.length);
  sx.forEach((k, i) => {
    assert.ok(Math.abs(seam(k.values[0], py[i].values[0]) - initial) < 1e-6, `seam moved at key ${i}`);
    assert.equal(k.time_offset, py[i].time_offset);
    assert.equal(k.curveType, 'FreeCurveInOut');
    assert.equal(py[i].curveType, 'FreeCurveInOut');
    const next = sx[i + 1];
    if (!next) return;
    const span = next.time_offset - k.time_offset;
    const dvS = next.values[0] - k.values[0], dvP = py[i + 1].values[0] - py[i].values[0];
    assert.equal(k.right_control.x / span, py[i].right_control.x / span);
    if (dvS && dvP) assert.ok(Math.abs(k.right_control.y / dvS - py[i].right_control.y / dvP) < 1e-9);
  });
  // With --no-ease both channels are Line, so the old point sampling still proves it directly.
  opScaleKeyframe(d, { selector:{id:s.id}, clear:true });
  opScaleKeyframe(d, { selector:{id:s.id}, at:1, focus:[600,60,300,200], hold:1, ease:false });
  for (const t of [92,92.2,92.4,94,94.8]) {
    assert.ok(Math.abs(seam(value(s,'KFTypeScaleX',t),value(s,'KFTypePositionY',t))-initial)<1e-6);
  }
  opScaleKeyframe(d, { selector:{id:s.id}, clear:true });
  opScaleKeyframe(d, { selector:{id:s.id}, at:1, focus:[600,60,300,200], hold:1 });
  assert.throws(() => opScaleKeyframe(d, { selector:{id:s.id}, at:5, focus:[0,500,200,200] }), {code:'FOCUS_MASKED'});
  d.materials.common_mask[0].config.invert = true;
  assert.throws(() => opScaleKeyframe(d,{selector:{id:s.id},at:5}),{code:'MOTION_MASK_UNSUPPORTED'});
});

test('explicit starting scale preserves a non-uniform vertical scale ratio', () => {
  const s = clip('face', {clip:{scale:{x:2,y:1.5},transform:{x:0,y:0},alpha:1}});
  opScaleKeyframe(doc(s),{selector:{id:s.id},at:1,from:1.6,to:1.8,hold:1});
  assert.ok(Math.abs(value(s,'KFTypeScaleY',92)-1.2)<1e-9);
  assert.ok(Math.abs(value(s,'KFTypeScaleY',92.4)-1.35)<1e-9);
  const unlocked = clip('unlocked', { uniform_scale: { on: false } });
  opScaleKeyframe(doc(unlocked), { selector: { id: unlocked.id }, at: 1, to: 1.8, hold: 1 });
  assert.equal(value(unlocked, 'KFTypeScaleY', 92.4), 1.8, 'unlinked equal scales still need both channels');
});

test('linked frame follows focus on its own time base; separate owners stay unchanged', () => {
  const s = clip('screen', { desc:'layout:screen-recording', screen_recording_id:'owner' });
  const frame = clip('border', { desc:'layout:screen-frame', screen_recording_id:'owner',
    source_timerange:{start:0,duration:U(10)} });
  const other = clip('other', { desc:'layout:screen-frame', screen_recording_id:'foreign' });
  const d = doc(s); d.tracks[0].segments.push(frame,other);
  s.clip.scale = {x:.8,y:.8}; frame.clip.scale = {x:.8,y:.8};
  const before = structuredClone(d);
  assert.throws(() => opScaleKeyframe(d, {selector:{id:s.id},at:1,focus:[800,100,300,300],hold:1}), {code:'MOTION_FRAME_CLIPPED'});
  assert.deepEqual(d,before);
  opScaleKeyframe(d, {selector:{id:s.id},at:1,focus:[0,0,1920,1080],viewport:[0,0,1080,960],hold:1});
  for (const [p,fallback] of [['KFTypeScaleX',1.4],['KFTypePositionX',.1],['KFTypePositionY',-.2]]) {
    assert.equal(value(s,p,92.4,fallback),value(frame,p,1.2,fallback));
  }
  assert.equal(other.common_keyframes,undefined);
  opScaleKeyframe(d,{selector:{id:s.id},clear:true});
  delete frame.screen_recording_id; frame.screenRecordingId='owner';
  frame.uniform_scale={on:false}; frame.clip.scale.y=.6;
  frame.common_keyframes=[channel('KFTypeScaleX',[[0,.8],[10,.8]])];
  opScaleKeyframe(d,{selector:{id:s.id},at:1,to:.85,hold:1});
  assert.ok(Math.abs(value(frame,'KFTypeScaleY',1.2)-.6375)<1e-9);
  d.materials.speeds=[{id:'speed',curve_speed:{points:[1,2]}}]; s.extra_material_refs=['speed'];
  assert.throws(() => opScaleKeyframe(d,{selector:{id:s.id},at:1}),{code:'MOTION_SPEED_CURVE'});
  assert.throws(() => opScaleKeyframe(doc(clip('hidden',{clip:{alpha:0}})),{selector:{id:'hidden'},at:1}),{code:'MOTION_HIDDEN'});
});

test('a focus rect a rounding past the split row clamps to it; a real overshoot names the visible band', () => {
  const masked = rotation => {
    const s = clip('screen', { extra_material_refs: ['mask'], enable_video_mask: true });
    const d = doc(s);
    d.materials.common_mask.push({ id: 'mask', resource_type: 'line', config: { rotation, centerY: .4 } });
    return { s, d };
  };
  const keysOf = s => s.common_keyframes.map(k => [k.property_type, k.keyframe_list.map(p => p.values[0])]);
  const seam = (scale, ty) => 960 - ty * 960 + (324 - 540) * .5625 * scale;   // row 324 of 1080
  for (const [rotation, focus, clamped] of [
    [0, [600, 100, 300, 224.5], [600, 100, 300, 224]],          // upper half: bottom 0.5px past row 324
    [180, [600, 323.5, 300, 200], [600, 324, 300, 199.5]],      // lower half: top 0.5px above row 324
  ]) {
    const a = masked(rotation), b = masked(rotation);
    const result = opScaleKeyframe(a.d, { selector: { id: 'screen' }, at: 1, focus, hold: 1, ease: false });
    opScaleKeyframe(b.d, { selector: { id: 'screen' }, at: 1, focus: clamped, hold: 1, ease: false });
    assert.deepEqual(keysOf(a.s), keysOf(b.s), `rotation ${rotation}: keys differ from the clamped rect`);
    assert.deepEqual(result.focus, clamped);
    assert.match(result.note, /clamped/);
    const initial = seam(1.4, -.2);
    for (const t of [92, 92.2, 92.4, 94, 94.8]) {
      assert.ok(Math.abs(seam(value(a.s, 'KFTypeScaleX', t), value(a.s, 'KFTypePositionY', t)) - initial) < 1e-6, 'seam moved');
    }
  }
  // A viewport that ends on the seam, typed as a round number, is one that ends on the seam.
  for (const rotation of [0, 180]) {
    const at = by => ({ selector: { id: 'screen' }, at: 1, focus: rotation ? [600, 400, 300, 200] : [600, 60, 300, 200], hold: 1, viewport: rotation
      ? [0, Math.round(seam(1.4, -.2) - by), 1080, 400] : [0, 0, 1080, Math.round(seam(1.4, -.2) + by)] });
    assert.equal(Math.round(seam(1.4, -.2)) === seam(1.4, -.2), false, 'the seam is no whole number here');
    for (const by of [-0.5, 0, 0.5]) assert.doesNotThrow(() => opScaleKeyframe(masked(rotation).d, at(by)), `${rotation} ${by}`);
    assert.throws(() => opScaleKeyframe(masked(rotation).d, at(3)), error => error.code === 'FOCUS_MASKED'
      && error.message.endsWith(`Keep the viewport ${rotation ? 'below' : 'above'} the seam.`));
  }
  const { s, d } = masked(0);
  const before = structuredClone(s);
  assert.throws(() => opScaleKeyframe(d, { selector: { id: 'screen' }, at: 1, focus: [600, 100, 300, 274], hold: 1 }),
    err => err.code === 'FOCUS_MASKED' && /split row \d/.test(err.message)
      && JSON.stringify(err.details.visibleSource) === JSON.stringify([0, 324]));
  assert.deepEqual(s, before);
});

test('a focus at the edge of the picture opens no empty strip beside it, with and without a split', () => {
  // A 1728x1024 recording in the top third of a split: 1080x640, whole above the seam.
  const recording = masked => {
    const s = clip('screen', { clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 2 / 3 }, alpha: 1 },
      ...(masked ? { extra_material_refs: ['mask'], enable_video_mask: true } : {}) });
    const d = doc(s);
    Object.assign(d.materials.videos[0], { width: 1728, height: 1024 });
    if (masked) d.materials.common_mask.push({ id: 'mask', resource_type: 'line', config: { rotation: 0, centerY: -1 } });
    return { s, d };
  };
  const edges = (scale, tx, ty) => [540 + tx * 540 - 540 * scale, 540 + tx * 540 + 540 * scale, 960 - ty * 960 - 320 * scale, 960 - ty * 960 + 320 * scale];
  for (const masked of [true, false]) {
    for (const focus of [[0, 384, 1080, 640], [0, 0, 700, 400], [1028, 624, 700, 400], [0, 0, 1728, 1024]]) {
      const { s, d } = recording(masked);
      const result = opScaleKeyframe(d, { selector: { id: s.id }, at: 1, focus, viewport: [0, 0, 1080, 640], hold: 1 });
      const [left, right, top, bottom] = edges(result.to, result.transform.x, result.transform.y);
      assert.ok(left <= 1e-6 && right >= 1080 - 1e-6 && top <= 1e-6 && bottom >= 640 - 1e-6, `${masked} ${focus}: ${[left, right, top, bottom]}`);
      if (focus[0] === 0 && focus[2] < 1728) assert.match(result.note, /the picture stands \d+x\d+ px off the asked place/);
      const camera = recording(masked), region = { start: 1, end: 3, focus, viewport: [0, 0, 1080, 640] };
      const [path] = planScreenMotion(camera.d, { segment: 'screen', regions: [region] }).clips;
      const [x, , tx, ty] = path.points[1].v;
      assert.deepEqual([x, tx, ty].map(v => v.toFixed(9)), [result.to, result.transform.x, result.transform.y].map(v => v.toFixed(9)), 'screen-motion stands at the same place');
    }
  }
  const middle = recording(true);
  assert.equal(opScaleKeyframe(middle.d, { selector: { id: 'screen' }, at: 1, focus: [600, 300, 500, 300], hold: 1 }).note, undefined, 'a focus with room around it stands where it was asked');
});

test('a focus that would not be seen is refused, with the part of the recording that stands there', () => {
  // A phone recording of 1080x2340 at its full width in the top third: 640 rows stand there, from row `first` on.
  const fit = 1920 / 2340, scale = 1 / fit;
  const phone = ({ seam = true, split = false, first = 1080 } = {}) => {
    const s = clip('screen', { clip: { scale: { x: scale, y: scale }, transform: { x: 0, y: (960 - (1170 - first)) / 960 }, alpha: 1 },
      ...(seam ? { extra_material_refs: ['mask'], enable_video_mask: true } : {}) });
    const d = doc(s);
    Object.assign(d.materials.videos[0], { width: 1080, height: 2340 });
    d.materials.common_mask.push({ id: 'mask', resource_type: 'line', config: { rotation: 0, centerY: 1 - 2 * (first + 640) / 2340 } });
    if (split) {
      // The face of a split, over the recording: its lower part, from canvas row 640 on.
      d.materials.videos.push({ ...d.materials.videos[0], id: 'face', width: 1080, height: 1920 });
      d.materials.common_mask.push({ id: 'below', resource_type: 'line', config: { rotation: 180, centerY: 1 - 2 * 640 / 1920 } });
      d.tracks.push({ type: 'video', flag: 2, name: 'content', segments: [clip('talk', { material_id: 'face', enable_video_mask: true, extra_material_refs: ['below'],
        clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 } })] });
    }
    return d;
  };
  const rows = ({ to, transform }, [, y, , h]) => [y, y + h].map(row => Math.round(960 - transform.y * 960 + (row - 1170) * fit * to));
  const zoom = (d, focus, more) => opScaleKeyframe(d, { selector: { id: 'screen' }, at: 1, hold: 1, focus, ...more });
  const top = { viewport: [0, 0, 1080, 640] };
  for (const [options, focus, more] of [[{}, [0, 0, 400, 200], {}], [{}, [0, 0, 400, 200], top], [{ seam: false }, [200, 2000, 600, 200], top]]) {
    const [, y, , h] = focus;
    assert.throws(() => zoom(phone(options), focus, more), { code: 'FOCUS_MASKED', message: `The middle of the focus (source rows ${y}-${y + h}) would not be seen: `
      + `only source rows 1080-1720 stand in that place. Select a region inside them, or bring this part there first: layout broll --row ${y + h / 2}.` });
  }
  assert.throws(() => zoom(phone(), [0, 1600, 400, 400]), { code: 'FOCUS_MASKED', message: /only source rows 1080-1720 are visible above the seam/ });
  // The seam ends what the picture has to cover: the whole of what stands there needs no zoom, also when the
  // recording goes on far below the seam.
  for (const first of [1080, 0]) {
    const whole = zoom(phone({ first }), [0, first, 1080, 640]);
    assert.deepEqual([whole.to.toFixed(6), rows(whole, [0, first, 1080, 640])], [scale.toFixed(6), [0, 640]], `from row ${first}`);
  }
  // Without a seam of its own the recording goes on under the face, where nobody sees whether it ends.
  for (const more of [{}, top]) {
    const low = zoom(phone({ seam: false, split: true }), [200, 2000, 600, 200], more);
    assert.deepEqual([rows(low, [0, 2000, 0, 200]), low.note], [[158, 482], undefined], JSON.stringify(more));
  }
  const away = phone();
  away.tracks[0].segments[0].clip.transform.x = -3;
  assert.throws(() => zoom(away, [0, 1100, 400, 200]), { code: 'MOTION_HIDDEN' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { opScaleKeyframe } from '../src/add.mjs';
import { applyFreeCurve, FREE_CURVE_HANDLES, freeCurveControls, keyframeValue } from '../src/easing.mjs';
import { opPunch } from '../src/punch.mjs';

const U = x => Math.round(x * 1e6);
const clip = (id, extra = {}) => ({ id, material_id: 'video', extra_material_refs: [],
  source_timerange: { start: U(90), duration: U(20) },
  target_timerange: { start: 0, duration: U(10) },
  clip: { scale: { x: 1.4, y: 1.4 }, transform: { x: .1, y: -.2 }, alpha: 1 }, ...extra });
const doc = segment => ({ canvas_config: { width: 1080, height: 1920 },
  materials: { videos: [{ id: 'video', width: 1920, height: 1080 }], common_mask: [] },
  tracks: [{ type: 'video', flag: 2, segments: [segment] }] });

const publish = { text: 'Publish', conf: 0.9, x: 0.40, y: 0.80, w: 0.12, h: 0.05 };

test('--no-ease restores Line; control objects on Line do not mean easing', () => {
  const s = clip('face');
  const result = opScaleKeyframe(doc(s), { selector: { id: s.id }, at: 2, ramp: 0.25, hold: 1, ease: false });
  assert.equal(result.ease, false);
  assert.equal(result.easePosition, false);
  assert.equal(result.verifiedIn, undefined);
  const keys = s.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  assert.ok(keys.every(k => k.curveType === 'Line'));
  assert.ok(keys.every(k => k.left_control && k.right_control),
    'CapCut writes control objects on Line points too — test curveType, not presence');
  assert.ok(keys.every(k => k.left_control.x === 0 && k.right_control.x === 0));
});

test('a bare camera move eases by default (Q01) — the flag is no longer the gate', () => {
  const s = clip('face');
  const result = opScaleKeyframe(doc(s), { selector: { id: s.id }, at: 2, ramp: 0.25, hold: 1 });
  assert.equal(result.ease, true);
  assert.equal(result.verifiedIn, 'CapCut 9.4.0');
  const keys = s.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  assert.ok(keys.every(k => k.curveType === 'FreeCurveInOut'));
});

test('--ease writes FreeCurveInOut on ScaleX with harvested handle shape', () => {
  const s = clip('face');
  const result = opScaleKeyframe(doc(s), { selector: { id: s.id }, at: 2, ramp: 0.25, hold: 1, ease: true });
  assert.equal(result.ease, true);
  assert.equal(s.common_keyframes.some(k => k.property_type === 'KFTypePositionX'), false,
    'a scale-only push writes no position keys at all, eased or not');
  const keys = s.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  assert.ok(keys.every(k => k.curveType === 'FreeCurveInOut'));
  const first = keys[0], second = keys[1];
  const span = second.time_offset - first.time_offset;
  const dv = second.values[0] - first.values[0];
  assert.equal(first.right_control.x, Math.round(FREE_CURVE_HANDLES.outX * span));
  assert.ok(Math.abs(first.right_control.y - FREE_CURVE_HANDLES.outY * dv) < 1e-9);
  assert.equal(second.left_control.x, Math.round(FREE_CURVE_HANDLES.inX * span));
});

test('--focus eases PositionX/Y with scale by default; --no-ease returns both to Line', () => {
  // Position is pinned to the scale on a focus move, so easing one without the other would
  // slide the target mid-ramp. They travel together now.
  const s = clip('screen');
  const result = opScaleKeyframe(doc(s), {
    selector: { id: s.id }, at: 1, hold: 1,
    focus: [600, 60, 300, 200],
  });
  const pos = s.common_keyframes.find(k => k.property_type === 'KFTypePositionX').keyframe_list;
  const scale = s.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  assert.equal(result.ease, true);
  assert.equal(result.easePosition, true);
  assert.ok(scale.every(k => k.curveType === 'FreeCurveInOut'));
  assert.ok(pos.every(k => k.curveType === 'FreeCurveInOut'));
  assert.equal(result.verifiedIn, 'CapCut 9.4.0');
  assert.equal(result.unverified, undefined);
  assert.ok(pos.every(k => k.graphID === ''));

  const s2 = clip('screen2');
  const off = opScaleKeyframe(doc(s2), {
    selector: { id: s2.id }, at: 1, hold: 1, ease: false,
    focus: [600, 60, 300, 200],
  });
  assert.equal(off.easePosition, false, '--no-ease wins over the position default');
  const pos2 = s2.common_keyframes.find(k => k.property_type === 'KFTypePositionX').keyframe_list;
  const scale2 = s2.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  assert.ok(pos2.every(k => k.curveType === 'Line'));
  assert.ok(scale2.every(k => k.curveType === 'Line'));
});

test('a picture that fills the frame covers it on every frame of a move', () => {
  const W = 1080, H = 1920;
  for (const move of [{ to: 1.08, hold: 0.8 }, { focus: [80, 140, 540, 960], hold: 0.8 }, { from: 1.2, to: 1, hold: 0 }]) {
    const s = { ...clip('face'), source_timerange: { start: 0, duration: U(10) }, clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 } };
    const d = { ...doc(s), materials: { videos: [{ id: 'video', width: W, height: H }], common_mask: [] } };
    opScaleKeyframe(d, { selector: { id: s.id }, at: 2, ramp: 0.4, ...move });
    const at = (property, t, rest) => keyframeValue(s.common_keyframes.find(k => k.property_type === property)?.keyframe_list, t, rest);
    let most = 0;
    for (let t = U(2); t <= U(5); t += U(1 / 30)) {
      const scale = at('KFTypeScaleX', t), x = at('KFTypePositionX', t, 0), y = at('KFTypePositionY', t, 0);
      assert.ok(scale >= 1 + Math.max(Math.abs(x), Math.abs(y)) - 1e-6, `${JSON.stringify(move)}: a black edge at ${t / 1e6}s (scale ${scale})`);
      most = Math.max(most, scale);
    }
    if (move.to === 1.08) assert.ok(most > 1.081, 'the push itself still runs a little past its end');
  }
});

test('applyFreeCurve matches freeCurveControls on neighbouring legs', () => {
  const list = [
    { time_offset: 0, values: [1], left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 } },
    { time_offset: 200_000, values: [1.6], left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 } },
  ];
  const eased = applyFreeCurve(list);
  const expected = freeCurveControls({
    outSpan: 200_000, inSpan: 0, outDv: 0.6, inDv: 0,
  });
  assert.equal(eased[0].curveType, 'FreeCurveInOut');
  assert.equal(eased[0].right_control.x, expected.right_control.x);
  assert.ok(Math.abs(eased[0].right_control.y - expected.right_control.y) < 1e-9);
});

test('punch eases scale AND position without a flag; --no-ease restores Line', () => {
  const segment = {
    id: 'b0', material_id: 'FILE', desc: 'broll: screen',
    source_timerange: { start: 0, duration: U(10) },
    target_timerange: { start: 0, duration: U(10) },
    extra_material_refs: [],
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, alpha: 1 },
  };
  const d = {
    canvas_config: { width: 1080, height: 1920 },
    materials: { videos: [{ id: 'FILE', type: 'video', path: '/tmp/capcutctl-ease.mp4', width: 1920, height: 1080 }] },
    tracks: [{ type: 'video', flag: 2, segments: [segment] }],
  };
  const punchArgs = {
    segment: 'b0', on: 'Publish', at: 5, kind: 'click', zoom: 1.6, ramp: 0.2, hold: 1,
    boxes: [publish], clicks: [], moments: [], __seed: 'ease-punch',
  };
  const written = opPunch(d, { ...punchArgs });
  assert.equal(written.ease, true);
  assert.equal(written.easePosition, true);
  const scale = segment.common_keyframes.find(k => k.property_type === 'KFTypeScaleX').keyframe_list;
  const pos = segment.common_keyframes.find(k => k.property_type === 'KFTypePositionX').keyframe_list;
  assert.ok(scale.every(k => k.curveType === 'FreeCurveInOut'));
  assert.ok(pos.every(k => k.curveType === 'FreeCurveInOut'));

  const plain = JSON.parse(JSON.stringify(d));
  plain.tracks[0].segments[0].common_keyframes = [];
  const off = opPunch(plain, { ...punchArgs, ease: false });
  assert.equal(off.ease, false);
  assert.equal(off.easePosition, false);
  const seg2 = plain.tracks[0].segments[0];
  for (const property of ['KFTypeScaleX', 'KFTypePositionX']) {
    const keys = seg2.common_keyframes.find(k => k.property_type === property).keyframe_list;
    assert.ok(keys.every(k => k.curveType === 'Line'), `${property} should be Line under --no-ease`);
  }
});

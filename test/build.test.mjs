import './helpers/neutral-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { listSnapshots, readJson, restoreProjectSnapshot, stableJson } from '../src/core.mjs';
import { resolveAnchor, resolveAnchors } from '../src/anchors.mjs';
import { sourceToTimeline } from '../src/signature.mjs';
import { gateReport } from '../src/gate.mjs';
import { normalizePlan, runBuild } from '../src/build.mjs';
import { buildProject } from './helpers/polish-project.mjs';

// The helper's principal track: A = source 0–4 → timeline 0–4, B = source 10–14 → timeline 4–8.
const WORDS = [
  { word: 'hello', start: 1.0, end: 1.4 },
  { word: 'fast', start: 5.0, end: 5.4 },          // source 5 is cut out (between A and B)
  { word: 'أسرع', start: 11.0, end: 11.5 },         // survives: timeline 5.0
  { word: 'بعشر', start: 11.5, end: 11.9 },
  { word: 'fast', start: 12.5, end: 12.9 },        // the only SURVIVING "fast": timeline 6.5
];

function withWords(dir) {
  const file = path.join(path.dirname(dir), 'face.whisper-large.json');
  fs.writeFileSync(file, JSON.stringify({ segments: [{ start: 0, end: 14, text: '', words: WORDS }] }));
  return file;
}

function rewrite(dir, mutate) {
  const timeline = path.join(dir, 'Timelines', 'TIMELINE-ONE');
  for (const base of [dir, timeline]) {
    const doc = readJson(path.join(base, 'draft_info.json'));
    mutate(doc);
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) fs.writeFileSync(path.join(base, name), stableJson(doc));
  }
}

const docOf = dir => readJson(path.join(dir, 'draft_info.json'));

test('anchors count occurrences among the words that survived the cut', () => {
  const dir = buildProject();
  const mapper = sourceToTimeline(docOf(dir));
  assert.equal(resolveAnchor({ say: 'fast' }, WORDS.map(w => ({ text: w.word, start: w.start, end: w.end })), mapper).at, 6.5,
    'the first "fast" was cut, so the first one heard is the second in the take');
  const arabic = resolveAnchor({ say: 'اسرع بعشر' }, WORDS.map(w => ({ text: w.word, start: w.start, end: w.end })), mapper);
  assert.equal(arabic.at, 5, 'hamza folds, and a two-word phrase anchors on its first word');
  assert.throws(() => resolveAnchors([{ id: 'x', say: 'missing words' }], { doc: docOf(dir), words: [] }), /Orphaned anchors/);
});

test('edit plans refuse unknown keys and graphics without a time', () => {
  assert.throws(() => normalizePlan({ version: 1, grafics: [] }), /unknown edit plan keys: grafics/);
  assert.throws(() => normalizePlan({ version: 1, graphics: [{ template: 'keyword-super' }] }), /needs "say"/);
  const plan = normalizePlan({ version: 1 });
  assert.equal(plan.camera.stress, true, 'stress pushes are on by default');
  assert.equal(plan.sound.seams, 'motivated');
});

test('gate fails a static full-face edit and names why', () => {
  const report = gateReport(docOf(buildProject()));
  assert.equal(report.verdict, 'FAIL');
  for (const id of ['hook', 'proof', 'max-static']) assert.ok(report.failed.includes(id), `expected ${id} to fail`);
  assert.ok(!report.failed.includes('first-picture'), 'a face from the first frame is one fault: proof says it');
  assert.match(report.scope, /cannot see pixels/);
});

test('gate does not count word captions as graphic entrances', () => {
  const doc = docOf(buildProject());
  const words = Array.from({ length: 12 }, (_, i) => ({ id: `cap-${i}`, desc: 'captions:suheil:x:y',
    target_timerange: { start: i * 100000, duration: 100000 } }));
  const before = gateReport(doc).checks;
  doc.tracks.push({ id: 'CAPTIONS', type: 'text', name: 'captions:suheil', segments: words });
  const after = gateReport(doc).checks;
  for (const id of ['simultaneity', 'entrance-spacing']) {
    assert.deepEqual(after.find(c => c.id === id), before.find(c => c.id === id), `${id} ignores the caption track`);
  }
});

async function browserOr(t) {
  try {
    const { probeMograph } = await import('../src/mograph.mjs');
    await probeMograph({ template: 'keyword-super', params: { text: 'ok' } });
    return true;
  } catch (error) {
    if (['MOGRAPH_BROWSER'].includes(error.code)) { t.skip(`no headless Chromium: ${error.message.split('.')[0]}`); return false; }
    throw error;
  }
}

test('build places graphics on their words, is a no-op when nothing changed, and follows a recut', async t => {
  if (!(await browserOr(t))) return;
  const dir = buildProject();
  const words = withWords(dir);
  const plan = normalizePlan({
    version: 1, words, logos: false, layout: false, camera: { stress: false },
    sound: { seams: false, loudness: false },
    graphics: [{ id: 'kw', template: 'keyword-super', say: 'أسرع', params: { text: 'أسرع' } }],
  });
  const first = await runBuild(dir, plan, { forceRunning: true });
  const placed = () => docOf(dir).tracks.flatMap(tr => tr.segments || []).filter(s => s.desc === 'mograph:kw');
  assert.equal(placed().length, 1);
  const lead = 3 / 30;
  assert.ok(Math.abs(placed()[0].target_timerange.start / 1e6 - (5 - lead)) < 1 / 30, 'lands its lead frames before the word');
  const sidecar = readJson(path.join(dir, 'mograph', 'kw.json'));
  assert.match(path.basename(sidecar.file), /^kw-[0-9a-f]{16}\.mov$/, 'rendered under its fingerprint');
  assert.ok(fs.existsSync(sidecar.file));
  assert.equal(sidecar.anchor.say, 'أسرع');
  assert.ok(first.gate.checks.length > 5);

  const bytes = fs.readFileSync(path.join(dir, 'draft_info.json'), 'utf8');
  const again = await runBuild(dir, plan, { forceRunning: true });
  assert.equal(again.upToDate, true);
  assert.equal(fs.readFileSync(path.join(dir, 'draft_info.json'), 'utf8'), bytes, 'an unchanged rebuild writes nothing');

  // A recut: B now starts at 2s on the timeline (the take before it was shortened).
  rewrite(dir, doc => {
    const content = doc.tracks.find(tr => tr.name === 'content');
    const A = content.segments.find(s => s.id === 'A');
    A.target_timerange.duration = 2_000_000; A.source_timerange.duration = 2_000_000;
    content.segments.find(s => s.id === 'B').target_timerange.start = 2_000_000;
  });
  await runBuild(dir, plan, { forceRunning: true });
  assert.equal(placed().length, 1, 'rebuild replaces, never stacks');
  assert.ok(Math.abs(placed()[0].target_timerange.start / 1e6 - (3 - lead)) < 1 / 30, 'the graphic followed its word to 3s');

  // A recut that drops the word refuses by name.
  rewrite(dir, doc => {
    const B = doc.tracks.find(tr => tr.name === 'content').segments.find(s => s.id === 'B');
    B.source_timerange.start = 12_000_000;
  });
  await assert.rejects(runBuild(dir, plan, { forceRunning: true }), error => error.code === 'ANCHOR_ORPHANED' && /أسرع/.test(error.message));
});

test('harvest --profile measures the drafts it is given and writes only what they show', async () => {
  const { profileFromDrafts } = await import('../src/harvest.mjs');
  const dir = buildProject();
  rewrite(dir, doc => {
    const A = doc.tracks.find(tr => tr.name === 'content').segments.find(s => s.id === 'A');
    A.common_keyframes = [{ property_type: 'KFTypeScaleX', keyframe_list: [
      { time_offset: 0, values: [1] }, { time_offset: 200000, values: [1.2] }, { time_offset: 1800000, values: [1.2] }] }];
  });
  const profile = profileFromDrafts(path.dirname(dir), [path.basename(dir)]);
  assert.equal(profile.version, 1);
  assert.equal(profile.camera.push.scale, 1.2);
  assert.equal(profile.seams.hardCutsByDefault, true, 'no transitions in the drafts');
  assert.deepEqual(profile.provenance.drafts, [path.basename(dir)]);
  assert.equal(profile.tokens, undefined, 'tokens are not guessed from drafts');
});

// ---- build state travels with snapshots ----------------------------------------------------

const quiet = extra => normalizePlan({ version: 1, logos: false, layout: false, camera: { stress: false },
  sound: { seams: false, loudness: false }, ...extra });
const descs = dir => docOf(dir).tracks.flatMap(tr => tr.segments || []).map(s => s.desc);
const earliest = dir => listSnapshots(dir).at(-1).name;

test('build is not "up to date" after a restore took its outputs away', async () => {
  const dir = buildProject();
  const plan = quiet({ endcard: {} });
  await runBuild(dir, plan, { forceRunning: true });
  assert.ok(descs(dir).includes('sig:endcard'));
  assert.equal((await runBuild(dir, plan, { forceRunning: true })).upToDate, true, 'two builds in a row stay a no-op');
  restoreProjectSnapshot(dir, earliest(dir), { forceRunning: true });
  assert.ok(!descs(dir).includes('sig:endcard'));
  assert.equal(fs.existsSync(path.join(dir, '.capcutctl', 'build.json')), false, 'the pre-build snapshot had no build state');
  const again = await runBuild(dir, plan, { forceRunning: true });
  assert.notEqual(again.upToDate, true);
  assert.ok(descs(dir).includes('sig:endcard'), 'the endcard is back');
});

test('build rebuilds when its recorded outputs are gone even if the hash still matches', async () => {
  const dir = buildProject();
  const plan = quiet({ endcard: {} });
  await runBuild(dir, plan, { forceRunning: true });
  // A legacy snapshot (taken before build.json was captured) says nothing about build state:
  // restore strips only the hash and keeps `shots`.
  const snapshot = path.join(dir, '.capcutctl', 'history', earliest(dir));
  const manifest = readJson(path.join(snapshot, 'manifest.json'));
  manifest.absent = manifest.absent.filter(item => item !== '.capcutctl/build.json');
  fs.writeFileSync(path.join(snapshot, 'manifest.json'), stableJson(manifest));
  const stateFile = path.join(dir, '.capcutctl', 'build.json');
  fs.writeFileSync(stateFile, stableJson({ ...readJson(stateFile), shots: 'kept-shots-key' }));
  restoreProjectSnapshot(dir, path.basename(snapshot), { forceRunning: true });
  const state = readJson(stateFile);
  assert.equal(state.hash, undefined);
  assert.equal(state.shots, 'kept-shots-key');

  // A hash that matches but EVERY output gone (a restore that did not carry build.json) also
  // rebuilds; only some gone is a hand edit and is kept (build-stages.test.mjs).
  const rebuilt = await runBuild(dir, plan, { forceRunning: true });
  assert.notEqual(rebuilt.upToDate, true);
  const outputs = readJson(stateFile).outputs;
  assert.ok(outputs.length >= 1);
  rewrite(dir, doc => { for (const tr of doc.tracks) tr.segments = (tr.segments || []).filter(s => !outputs.includes(s.id)); });
  const missing = await runBuild(dir, plan, { forceRunning: true });
  assert.notEqual(missing.upToDate, true);
  assert.equal(missing.stages.reason, 'build outputs missing (restore?)');
  assert.ok(descs(dir).includes('sig:endcard'));
});

test('shots re-apply after a restore to before them, without stacking', async () => {
  const dir = buildProject();
  const broll = path.join(path.dirname(dir), 'screen.mp4');
  fs.writeFileSync(broll, 'screen');
  const shots = path.join(path.dirname(dir), 'shots.json');
  fs.writeFileSync(shots, JSON.stringify([{ decision: 'place', ops: [{ op: 'clip.add', media: broll, at: 1, duration: 2, src: 0,
    track: 'broll', volume: 0, width: 1080, height: 1920, mediaDuration: 20_000_000 }] }]));
  const plan = quiet({ shots });
  const first = await runBuild(dir, plan, { forceRunning: true });
  assert.equal(first.stages.shots.applied, 1);
  const brolls = () => docOf(dir).tracks.filter(tr => tr.name === 'broll').flatMap(tr => tr.segments || []).length;
  assert.equal(brolls(), 1);
  restoreProjectSnapshot(dir, earliest(dir), { forceRunning: true });
  assert.equal(brolls(), 0);
  const again = await runBuild(dir, plan, { forceRunning: true });
  assert.ok(again.stages.shots.applied > 0);
  assert.equal(brolls(), 1, 'applied once, not stacked');

  // A legacy restore keeps the shots key: a plain build trusts it, --force sees the clips are gone.
  const stateFile = path.join(dir, '.capcutctl', 'build.json');
  const kept = readJson(stateFile);
  restoreProjectSnapshot(dir, earliest(dir), { forceRunning: true });
  fs.writeFileSync(stateFile, stableJson({ ...kept, hash: undefined }));
  assert.equal((await runBuild(dir, plan, { forceRunning: true })).stages.shots.applied, 0);
  assert.equal(brolls(), 0);
  assert.equal((await runBuild(dir, plan, { forceRunning: true, force: true })).stages.shots.applied, 1);
  assert.equal(brolls(), 1);
});

test('a first build that fails only on captions names the next command and still exits 1', async t => {
  const { main, setOutput, buildNextHint } = await import('../src/cli.mjs');
  const dir = buildProject();
  const edit = path.join(path.dirname(dir), 'edit.json');
  fs.writeFileSync(edit, JSON.stringify({ version: 1, logos: false, layout: false, camera: { stress: false },
    sound: { seams: false, loudness: false }, endcard: {} }));
  let stdout = '';
  t.after(setOutput(chunk => { stdout += String(chunk); return true; }));
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });

  // The real fixture fails more than captions (it is a static full face): no hint, still 1.
  await main(['build', '--project', dir, '--edit', edit, '--force-running']);
  assert.equal(process.exitCode, 1);
  assert.match(stdout, /FAIL captions/);
  assert.doesNotMatch(stdout, /^next:/m, 'other failures are real: no "just add captions" hint');

  // The same build with every other check passing: captions is the only thing left.
  const real = await runBuild(dir, normalizePlan(JSON.parse(fs.readFileSync(edit, 'utf8'))), { forceRunning: true });
  const onlyCaptions = { ...real.gate, verdict: 'FAIL',
    checks: real.gate.checks.map(c => (c.id === 'captions' ? c : { ...c, ok: true })) };
  assert.ok(onlyCaptions.checks.some(c => c.id === 'captions' && !c.ok && /^no captions/.test(c.message)));
  const stub = { readEditPlan: file => JSON.parse(fs.readFileSync(file, 'utf8')),
    runBuild: async () => ({ hash: 'stub', gate: onlyCaptions }) };
  stdout = '';
  process.exitCode = undefined;
  await main(['build', '--project', dir, '--edit', edit, '--force-running'], { build: stub });
  assert.equal(process.exitCode, 1, 'the draft is not ready to post: the exit code does not change');
  assert.match(stdout, new RegExp(`^next: capcutctl captions --project '${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'$`, 'm'));

  stdout = '';
  await main(['build', '--project', dir, '--edit', edit, '--force-running', '--json'], { build: stub });
  assert.doesNotMatch(stdout, /next:/, '--json output is unchanged');

  // A build that fails keeps that in the project, so `export` does not take the old version for the new one.
  const failed = path.join(dir, '.capcutctl', 'build-failed.json');
  assert.equal(fs.existsSync(failed), false);
  await assert.rejects(main(['build', '--project', dir, '--edit', edit, '--force-running'],
    { build: { ...stub, runBuild: async () => { throw new Error('Cue 7 is bad'); } } }), /Cue 7/);
  assert.equal(readJson(failed).message, 'Cue 7 is bad');
  let during = null;
  await main(['build', '--project', dir, '--edit', edit, '--force-running'], { build: { ...stub, runBuild: async () => { during = readJson(failed); return stub.runBuild(); } } });
  assert.equal(during.pid, process.pid, 'while it writes, the project says so');
  assert.equal(fs.existsSync(failed), false);

  // Double captions is a different failure with its own fix.
  const doubled = { ...onlyCaptions, checks: onlyCaptions.checks.map(c => (c.id === 'captions'
    ? { ...c, message: '2 caption layers (a, b): double captions — keep one' } : c)) };
  assert.equal(buildNextHint(doubled, 'P'), null);
  assert.equal(buildNextHint({ ...onlyCaptions, verdict: 'PASS' }, 'P'), null);
  assert.equal(buildNextHint(onlyCaptions, 'Plain'), 'next: capcutctl captions --project Plain');
});

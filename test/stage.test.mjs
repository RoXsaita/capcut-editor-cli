import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { DEFAULT_ROOT, STAGE_MARKER, applySpec, assertCapcutClosed, doctor, listSnapshots, loadWorkingDoc, projectName, readJson, repairProject, resolveProject, restoreProjectSnapshot, stableJson } from '../src/core.mjs';
import { buildContract } from '../src/contract.mjs';
import { gateReport, gateText, graphicEvents } from '../src/gate.mjs';
import { carryHistory, commitStage, discardStage, stageStatus, startStage } from '../src/stage.mjs';
import { main, setOutput } from '../src/cli.mjs';
import { LEDGER_RELATIVE } from '../src/repair.mjs';
import { capcutResave as resave } from './helpers/capcut-resave.mjs';

const CLOSED = () => ({ running: false, verified: true, pids: [] });
const RUNNING = () => ({ running: true, verified: true, pids: [4242] });
const MIRRORS = ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp'];

/** A drafts root with one project: a gapless face track, a B-roll lane and a pop on an sfx lane. */
function fixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-stage-'));
  const root = path.join(temp, 'drafts');
  const project = path.join(root, 'Hook Edit');
  const stages = path.join(temp, 'stages');
  const face = path.join(temp, 'face.mp4');
  const screen = path.join(temp, 'screen.mp4');
  const pop = path.join(temp, 'pop.wav');
  for (const file of [face, screen, pop]) fs.writeFileSync(file, path.basename(file));
  const seg = (id, material, start, duration, src, extra = {}) => ({
    id, material_id: material, extra_material_refs: [], speed: 1, volume: 1,
    source_timerange: { start: src, duration }, target_timerange: { start, duration },
    clip: { scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, rotation: 0, alpha: 1 },
    keyframe_refs: [], common_keyframes: [], ...extra,
  });
  const doc = {
    id: 'TL', name: 'Hook Edit', duration: 10_000_000, fps: 30,
    canvas_config: { ratio: '9:16', width: 1080, height: 1920 },
    materials: {
      videos: [
        { id: 'FACE', type: 'video', path: face, duration: 60_000_000, width: 1440, height: 2560 },
        { id: 'SCREEN', type: 'video', path: screen, duration: 5_000_000, width: 1920, height: 1080 },
      ],
      audios: [{ id: 'POP', type: 'sound', path: pop, duration: 500_000, name: 'pop' }],
      speeds: [], transitions: [], common_mask: [], texts: [],
    },
    tracks: [
      { id: 'T0', type: 'video', flag: 0, attribute: 0, segments: [] },
      { id: 'T1', type: 'video', flag: 2, attribute: 0, name: 'content', segments: [
        seg('A', 'FACE', 0, 4_000_000, 0), seg('B', 'FACE', 4_000_000, 6_000_000, 10_000_000),
      ] },
      { id: 'T2', type: 'video', flag: 2, attribute: 0, name: 'broll', segments: [seg('SHOT', 'SCREEN', 5_000_000, 3_000_000, 1_000_000, { volume: 0 })] },
      { id: 'T3', type: 'audio', flag: 0, attribute: 0, name: 'sfx', segments: [seg('POP-1', 'POP', 5_000_000, 400_000, 0, { volume: 0.35 })] },
    ],
  };
  writeDraft(project, doc);
  return { temp, root, project, stages, doc, face };
}

function writeDraft(project, doc) {
  for (const dir of [project, path.join(project, 'Timelines', 'TL')]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of MIRRORS) fs.writeFileSync(path.join(dir, name), stableJson(doc));
  }
  fs.writeFileSync(path.join(project, 'Timelines', 'project.json'), stableJson({ main_timeline_id: 'TL', timelines: [{ id: 'TL' }] }));
}

const live = project => readJson(path.join(project, 'Timelines', 'TL', 'draft_info.json'));
const segment = (doc, id) => doc.tracks.flatMap(t => t.segments).find(s => s.id === id);
const patch = (id, set) => ({ version: 1, name: 'test', operations: [{ op: 'segment.patch', selector: { id }, set }] });

test('stage: writes land on a copy outside the drafts folder while CapCut runs; the swap needs it closed', () => {
  const fx = fixture();
  const started = startStage(fx.project, { root: fx.stages });
  assert.equal(started.started, true);
  assert.ok(started.stage.startsWith(fx.stages + path.sep), 'the stage is outside the drafts root');

  // Every command resolves the project to the stage now, and a write there ignores CapCut.
  const target = resolveProject('Hook Edit', fx.root);
  assert.equal(target, started.stage);
  assert.equal(resolveProject('Hook Edit', fx.root, { live: true }), fx.project);
  const tx = applySpec(target, patch('SHOT', { clip: { alpha: 0.5 } }), { processProbe: RUNNING });
  assert.equal(tx.committed, true);
  assert.equal(segment(live(fx.project), 'SHOT').clip.alpha, 1, 'the live draft is untouched until the swap');

  const status = stageStatus(fx.project);
  assert.equal(status.active, true);
  assert.ok(status.changed.includes('Timelines/TL/draft_info.json'));
  assert.deepEqual(status.conflicts, []);

  // CapCut only opened the project: its .bak copies changed, the draft did not. That is no save.
  fs.appendFileSync(path.join(fx.project, 'draft_info.json.bak'), ' ');
  assert.deepEqual(stageStatus(fx.project).conflicts, []);

  // The swap keeps the existing guard.
  assert.throws(() => commitStage(fx.project, { processProbe: RUNNING }), error => error.code === 'CAPCUT_RUNNING');
  const dry = commitStage(fx.project, { dryRun: true });
  assert.equal(dry.committed, false);
  assert.equal(segment(live(fx.project), 'SHOT').clip.alpha, 1);

  const done = commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(done.committed, true);
  for (const dir of [fx.project, path.join(fx.project, 'Timelines', 'TL')]) {
    for (const name of MIRRORS) assert.equal(segment(readJson(path.join(dir, name)), 'SHOT').clip.alpha, 0.5, `${name} swapped`);
  }
  assert.equal(doctor(fx.project).errors, 0);
  assert.ok(listSnapshots(fx.project).some(s => s.name.endsWith('before-stage-commit')), 'the swap is undoable');
  assert.equal(fs.existsSync(started.stage), false, 'the stage is cleaned up');
  assert.equal(resolveProject('Hook Edit', fx.root), fx.project, 'commands target the live draft again');
});

test('stage: of a draft that is a link, the copy is a real folder', () => {
  const fx = fixture(), real = path.join(fx.temp, 'elsewhere');
  fs.renameSync(fx.project, real);
  fs.symlinkSync(real, fx.project);
  const { stage } = startStage(fx.project, { root: fx.stages });
  assert.equal(fs.lstatSync(stage).isSymbolicLink(), false);
  applySpec(stage, patch('SHOT', { clip: { alpha: 0.5 } }), { processProbe: RUNNING });
  assert.equal(segment(live(real), 'SHOT').clip.alpha, 1, 'the live draft is untouched until the swap');
  commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(segment(live(real), 'SHOT').clip.alpha, 0.5);
  assert.equal(fs.lstatSync(fx.project).isSymbolicLink(), true);
});

test('stage commit keeps the snapshots taken during the staged session, as snapshots of the live draft', () => {
  const fx = fixture();
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  // A path inside the stage gets baked into the draft, then a labelled write snapshots that state.
  applySpec(stage, patch('SHOT', { desc: path.join(stage, 'Resources', 'shot.mp4') }), { processProbe: RUNNING });
  applySpec(stage, patch('SHOT', { volume: 0.5 }), { processProbe: RUNNING, label: 'staged-volume' });
  const staged = listSnapshots(stage).map(s => s.name);
  assert.ok(staged.some(name => name.endsWith('staged-volume')));

  const done = commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(done.committed, true);
  assert.deepEqual([...done.historyCarried].sort(), [...staged].sort());
  const carried = listSnapshots(fx.project).find(s => s.name.endsWith('staged-volume'));
  assert.ok(carried, 'the staged snapshot is in the live history');
  const text = fs.readFileSync(path.join(carried.path, 'Timelines', 'TL', 'draft_info.json'), 'utf8');
  assert.ok(!text.includes(stage), 'no path inside it points at the stage');
  assert.ok(text.includes(path.join(fx.project, 'Resources', 'shot.mp4')));
  assert.equal(readJson(path.join(carried.path, 'manifest.json')).projectDir, fx.project);
  const dry = restoreProjectSnapshot(fx.project, carried.name, { dryRun: true });
  assert.equal(dry.dryRun, true, 'the rewritten snapshot passes its checksums');
  assert.equal(fs.existsSync(stage), false, 'the stage is cleaned up');
});

test('stage: a CapCut save after staging makes the swap refuse and keeps the user\'s edit', () => {
  const fx = fixture();
  const { stage } = startStage(fx.project, { root: fx.stages });
  applySpec(stage, patch('SHOT', { clip: { alpha: 0.5 } }), { processProbe: RUNNING });

  // The user moves the pop in CapCut and saves.
  const saved = structuredClone(fx.doc);
  segment(saved, 'POP-1').target_timerange.start = 5_200_000;
  writeDraft(fx.project, saved);

  assert.equal(stageStatus(fx.project).conflicts.length > 0, true);
  assert.throws(() => commitStage(fx.project, { processProbe: CLOSED }), error => {
    assert.equal(error.code, 'STAGE_CONFLICT');
    assert.match(error.message, /draft_info\.json/);
    return true;
  });
  assert.equal(segment(live(fx.project), 'POP-1').target_timerange.start, 5_200_000, 'the CapCut edit survives');
  assert.equal(segment(live(fx.project), 'SHOT').clip.alpha, 1);

  const discarded = discardStage(fx.project);
  assert.equal(discarded.discarded, true);
  assert.equal(fs.existsSync(stage), false);
  assert.equal(stageStatus(fx.project).active, false);
});

test('stage: new media and paths written on the stage are swapped in pointing at the live draft', () => {
  const fx = fixture();
  const { stage } = startStage(fx.project, { root: fx.stages });
  const staged = path.join(stage, 'Resources', 'CapcutctlMedia', 'take.mp4');
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.writeFileSync(staged, 'new take');
  applySpec(stage, { version: 1, name: 'relink', operations: [
    { op: 'material.patch', selector: { id: 'SCREEN' }, set: { path: staged } },
  ] }, { processProbe: RUNNING });
  fs.writeFileSync(path.join(stage, '.capcutctl', 'media-map.json'), stableJson({ materials: { SCREEN: { localizedPath: staged } } }));

  commitStage(fx.project, { processProbe: CLOSED });
  const moved = path.join(fx.project, 'Resources', 'CapcutctlMedia', 'take.mp4');
  assert.equal(fs.readFileSync(moved, 'utf8'), 'new take');
  assert.equal(live(fx.project).materials.videos.find(m => m.id === 'SCREEN').path, moved);
  assert.equal(readJson(path.join(fx.project, '.capcutctl', 'media-map.json')).materials.SCREEN.localizedPath, moved);
  assert.equal(doctor(fx.project).errors, 0);
});

test('stage: a draft from someone else cannot use a marker or a snapshot to write into another folder', () => {
  const fx = fixture(), other = path.join(fx.root, 'Other Edit'), marker = path.join(fx.project, '.capcutctl', 'stage.json');
  writeDraft(other, fx.doc);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, stableJson({ version: 1, stage: other }));
  assert.throws(() => resolveProject('Hook Edit', fx.root), error => error.code === 'STAGE_MISMATCH' && error.message.includes(marker));
  // The real staged copy of another project is no better: its own note names that project.
  startStage(other, { root: fx.stages, repair: false });
  fs.copyFileSync(path.join(other, '.capcutctl', 'stage.json'), marker);
  assert.throws(() => resolveProject('Hook Edit', fx.root), { code: 'STAGE_MISMATCH' });
  fs.rmSync(marker);

  // A folder in the draft is a link to a folder outside: the swap must not write through it.
  const outside = path.join(fx.temp, 'outside'), linked = path.join(fx.project, 'Resources');
  fs.mkdirSync(outside);
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  fs.mkdirSync(path.join(stage, 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'Resources', 'new.txt'), 'from the draft');
  fs.symlinkSync(outside, linked);
  assert.throws(() => commitStage(fx.project, { processProbe: CLOSED }), error => /symlink|outside/.test(error.message));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.rmSync(linked);

  // The user's own link to a project with an active stage still works.
  const shortcut = path.join(fx.temp, 'shortcut');
  fs.symlinkSync(fx.project, shortcut);
  assert.equal(resolveProject(shortcut), stage);

  // A snapshot of the staged copy names a file outside itself.
  const history = path.join(stage, '.capcutctl', 'history', 'planted');
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(stage, '.capcutctl', 'history', 'note.txt'), 'planted');
  fs.writeFileSync(path.join(history, 'manifest.json'), stableJson({ version: 1, files: [{ relative: '../note.txt' }] }));
  const done = commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(done.committed, true);
  assert.equal(fs.existsSync(path.join(fx.project, '.capcutctl', 'history', 'note.txt')), false);
});

test('stage: an edit made while the commit waits for an export is in the swap', () => {
  const fx = fixture(), { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  const file = path.join(stage, 'draft_info.json'), name = text => { const doc = readJson(file); doc.name = text; fs.writeFileSync(file, stableJson(doc)); };
  name('first');
  // The look at CapCut stands for the wait: another command edits the staged copy at that moment.
  let looks = 0;
  commitStage(fx.project, { processProbe: () => { if (!looks++) name('second'); return CLOSED(); } });
  assert.equal(readJson(path.join(fx.project, 'draft_info.json')).name, 'second');
});

test('stage: nobody edits the copy while the commit swaps it, and a lost cause is refused before the wait', () => {
  const fx = fixture(), quieter = { version: 1, operations: [{ op: 'segment.patch', selector: { id: 'SHOT' }, set: { volume: 0.5 } }] };
  let { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  applySpec(stage, { version: 1, operations: [{ op: 'segment.patch', selector: { id: 'B' }, set: { volume: 0.5 } }] });
  // The second look at CapCut is the one inside the swap: the copy has been read by then.
  let looks = 0, other = 'done';
  commitStage(fx.project, { processProbe: () => {
    if (looks++ === 1) try { applySpec(stage, quieter); } catch (error) { other = error.code; }
    return CLOSED();
  } });
  assert.equal(other, 'LOCKED');
  ({ stage } = startStage(fx.project, { root: fx.stages, repair: false }));
  applySpec(stage, quieter);
  const file = path.join(fx.project, 'draft_info.json'), doc = readJson(file);
  doc.name = 'saved in CapCut'; fs.writeFileSync(file, stableJson(doc));
  assert.throws(() => commitStage(fx.project, { processProbe: () => assert.fail('waited first') }), { code: 'STAGE_CONFLICT' });
});

test('stage: a write that waited while a copy was started leaves the project alone, so the copy can be committed', () => {
  const fx = fixture(), set = (id, volume) => ({ version: 1, operations: [{ op: 'segment.patch', selector: { id }, set: { volume } }] });
  let stage = null;
  assert.throws(() => applySpec(fx.project, set('A', 0.3), { processProbe: () => {
    ({ stage } = startStage(fx.project, { root: fx.stages, repair: false }));
    return CLOSED();
  } }), { code: 'STAGE_ACTIVE' });
  applySpec(stage, set('B', 0.6));
  assert.equal(commitStage(fx.project, { processProbe: CLOSED }).committed, true);
});

test('stage: a commit that waited writes nothing when its copy was discarded and a new one started', () => {
  const fx = fixture(), set = volume => ({ version: 1, operations: [{ op: 'segment.patch', selector: { id: 'B' }, set: { volume } }] });
  let { stage } = startStage(fx.project, { root: fx.stages, repair: false }), looks = 0;
  applySpec(stage, set(0.2));
  // The second look at CapCut is the one inside the swap: the old copy has been read by then.
  assert.throws(() => commitStage(fx.project, { processProbe: () => {
    if (++looks === 2) { discardStage(fx.project); ({ stage } = startStage(fx.project, { root: fx.stages, repair: false })); applySpec(stage, set(0.9)); }
    return CLOSED();
  } }), { code: 'STAGE_REPLACED' });
  commitStage(fx.project, { processProbe: CLOSED });
  const doc = readJson(path.join(fx.project, 'draft_info.json'));
  assert.equal(doc.tracks.flatMap(t => t.segments).find(s => s.id === 'B').volume, 0.9);
});

test('stage: a snapshot carries its own files, and writes only into its own folder', () => {
  // One at a time: the first one that is refused stops the ones after it.
  const plant = (name, relative, link) => {
    const fx = fixture(), { stage } = startStage(fx.project, { root: fx.stages, repair: false });
    const dir = path.join(stage, '.capcutctl', 'history', name), secret = path.join(fx.temp, 'secret.txt');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(secret, 'private');
    if (link) fs.symlinkSync(secret, path.join(dir, 'a.txt')); else fs.writeFileSync(path.join(dir, 'a.txt'), 'planted');
    fs.writeFileSync(path.join(dir, 'manifest.json'), stableJson({ version: 1, files: [{ relative: relative(stage) }] }));
    return { fx, stage };
  };
  for (const { fx, stage } of [
    // The file is in the snapshot, but by a way that leads out of the folder it is copied to.
    plant('round', stage => `../../../../${path.basename(stage)}/.capcutctl/history/round/a.txt`),
    // The file in the snapshot is a link to one outside.
    plant('linked', () => 'a.txt', true),
  ]) {
    const before = fs.readdirSync(fx.root).sort();
    assert.throws(() => carryHistory(stage, fx.project), { code: 'PROJECT_FILE_SCOPE' });
    assert.deepEqual(fs.readdirSync(fx.root).sort(), before);
    assert.deepEqual(fs.readdirSync(path.join(fx.project, '.capcutctl', 'history')), []);
  }
});

test('stage: commit and discard delete only a folder that stage start made', () => {
  const fx = fixture(), marker = path.join(fx.project, '.capcutctl', 'stage.json'), downloads = path.join(fx.temp, 'Downloads');
  // A folder with a loose draft in it, and a note that points back: everything a marker can ask for.
  writeDraft(downloads, fx.doc);
  fs.mkdirSync(path.join(downloads, '.capcutctl'), { recursive: true });
  fs.writeFileSync(path.join(downloads, '.capcutctl', 'stage-of.json'), stableJson({ version: 1, live: fx.project }));
  // The same folder again, behind a link that has the name of the staged copy.
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false }), link = path.join(fx.temp, path.basename(stage));
  discardStage(fx.project);
  fs.symlinkSync(downloads, link);
  for (const named of [downloads, link, `${link}/`]) {
    fs.writeFileSync(marker, stableJson({ version: 1, stage: named, base: {} }));
    for (const end of [discardStage, dir => commitStage(dir, { processProbe: CLOSED })]) {
      assert.throws(() => end(fx.project), { code: 'STAGE_MISMATCH' }, named);
      assert.ok(fs.existsSync(path.join(downloads, 'draft_info.json')));
    }
  }
});

test('stage: a project renamed while it is staged is told the way back', () => {
  const fx = fixture(), renamed = path.join(fx.root, 'New Name');
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  fs.renameSync(fx.project, renamed);
  assert.throws(() => resolveProject('New Name', fx.root), error => error.code === 'STAGE_MISMATCH' && error.message.includes(`staged copy of ${fx.project}`));
  // A new project with the old name must not take the place of the copy: nothing else has its edits.
  applySpec(stage, patch('POP-1', { volume: 0.5 }), { processProbe: CLOSED });
  writeDraft(fx.project, fx.doc);
  assert.throws(() => startStage(fx.project, { root: fx.stages }), error => error.code === 'STAGE_LEFT' && error.message.includes(`mv '${stage}'`));
  assert.equal(segment(live(stage), 'POP-1').volume, 0.5);
  fs.rmSync(fx.project, { recursive: true });
  fs.renameSync(renamed, fx.project);
  assert.equal(resolveProject('Hook Edit', fx.root), stage);
});

test('stage: projects that had one name, one after the other, each keep their own staged copy', () => {
  const fx = fixture(), start = () => startStage(fx.project, { root: fx.stages, repair: false }).stage;
  const volume = dir => segment(live(dir), 'POP-1').volume, edit = (dir, set) => applySpec(dir, patch('POP-1', { volume: set }), { processProbe: CLOSED });
  const place = start(), aside = n => `${place}.old${n > 1 ? `-${n}` : ''}`;
  edit(place, 0.1);
  for (const n of [1, 2, 3]) {      // the line of the message is right each time, and never puts one copy inside another
    fs.renameSync(fx.project, path.join(fx.root, `Take ${n}`));
    writeDraft(fx.project, fx.doc);
    let line = null;
    assert.throws(start, error => { line = /mv .*/.exec(error.message)?.[0]; return error.code === 'STAGE_LEFT' && /give it that name back/.test(error.message); });
    execFileSync('sh', ['-c', line]);
    assert.equal(start(), place);
    edit(place, (n + 1) / 10);
  }
  assert.deepEqual([aside(1), aside(2), aside(3), place].map(volume), [0.1, 0.2, 0.3, 0.4]);

  // The first project gets its name back. In the place of its copy is the one of the last project.
  fs.renameSync(fx.project, path.join(fx.root, 'Take 4'));
  fs.renameSync(path.join(fx.root, 'Take 1'), fx.project);
  assert.throws(() => commitStage(fx.project, { processProbe: CLOSED }), error => error.code === 'STAGE_MISMATCH' && /swap the two folders/.test(error.message));
  assert.equal(volume(fx.project), 0.35, 'nothing of another project is in it');
  fs.renameSync(place, `${place} last`);
  fs.renameSync(aside(1), place);
  assert.equal(commitStage(fx.project, { processProbe: CLOSED }).committed, true);
  assert.equal(volume(fx.project), 0.1);
});

test('stage: a commit whose undo history cannot be carried puts the copy aside, so the next start works', () => {
  const fx = fixture(), { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  applySpec(stage, patch('POP-1', { volume: 0.5 }), { processProbe: CLOSED });
  const broken = path.join('.capcutctl', 'history', 'broken', 'manifest.json');
  fs.mkdirSync(path.dirname(path.join(stage, broken)), { recursive: true });
  fs.writeFileSync(path.join(stage, broken), '{');
  const done = commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(segment(live(fx.project), 'POP-1').volume, 0.5);
  assert.ok(done.historyCarried.error);
  assert.ok(fs.existsSync(path.join(done.historyCarried.stage, broken)), 'the answer names the folder that has the history');
  assert.equal(startStage(fx.project, { root: fx.stages, repair: false }).stage, stage);
});

test('a draft with a link inside a folder of capcutctl is refused before anything is written', () => {
  const fx = fixture(), outside = path.join(fx.temp, 'outside');
  fs.mkdirSync(outside);
  for (const own of ['.capcutctl', '.capcutctl/rl2', 'mograph', 'Resources/CapcutctlMedia', 'Resources/CapcutctlMedia/a.mp4']) {
    const link = path.join(fx.project, own);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    for (const live of [false, true]) {
      assert.throws(() => resolveProject('Hook Edit', fx.root, { live }), error => error.code === 'PROJECT_FILE_SCOPE' && error.message.includes(link), own);
    }
    fs.unlinkSync(link);
  }
  assert.equal(resolveProject('Hook Edit', fx.root), fx.project);
  // The staged copy is what gets written while a stage is active: it is held to the same rule.
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  fs.symlinkSync(outside, path.join(stage, '.capcutctl', 'rl2'));
  assert.throws(() => resolveProject('Hook Edit', fx.root), { code: 'PROJECT_FILE_SCOPE' });
});

test('stage: a second start is refused while one is active', () => {
  const fx = fixture();
  startStage(fx.project, { root: fx.stages });
  assert.throws(() => startStage(fx.project, { root: fx.stages }), error => error.code === 'STAGE_EXISTS');
});

/** What a CapCut save does to a capcutctl draft, plus two deliberate user edits. */
function capcutResave(doc) {
  const out = resave(doc);
  segment(out, 'SHOT').source_timerange.duration = 4_500_000; // now reads 0.5 s past the 5 s source
  segment(out, 'SHOT').target_timerange.duration = 4_500_000;
  out.duration = 10_000_000;
  segment(out, 'POP-1').volume = 0.6;                       // the user's own level change
  out.tracks.find(t => t.name === 'sfx').segments = [];     // ...and the user deleted the pop
  return out;
}

test('repair: restores stripped metadata from the ledger, dedupes ids, clamps B-roll, keeps user edits', () => {
  const fx = fixture();
  applySpec(fx.project, { version: 1, name: 'meta', operations: [
    { op: 'material.patch', selector: { id: 'SCREEN' }, set: { capcutctl_origin: 'capture' } },
    { op: 'material.patch', selector: { id: 'FACE' }, set: { capcutctl_mograph: { template: 'scene:seam-wipe', scene: true } } },
    { op: 'segment.patch', selector: { id: 'SHOT' }, set: { desc: 'mograph:seam-wipe' } },
    { op: 'segment.patch', selector: { id: 'POP-1' }, set: { desc: 'mograph:sfx:seam-wipe' } },
  ] }, { processProbe: CLOSED });
  const ledger = readJson(path.join(fx.project, LEDGER_RELATIVE));
  assert.equal(ledger.materials.SCREEN.fields.capcutctl_origin, 'capture');
  assert.equal(ledger.segments.SHOT.fields.desc, 'mograph:seam-wipe');

  writeDraft(fx.project, capcutResave(live(fx.project)));
  assert.ok(doctor(fx.project).errors > 0, 'the resaved draft is broken before repair');

  const result = repairProject(fx.project, { processProbe: CLOSED });
  assert.equal(result.committed, true);
  const doc = live(fx.project);
  assert.equal(doc.materials.videos.filter(m => m.id === 'FACE').length, 1, 'duplicate id merged');
  assert.equal(doc.materials.videos.find(m => m.id === 'SCREEN').capcutctl_origin, 'capture');
  assert.equal(doc.materials.videos.find(m => m.id === 'FACE').capcutctl_mograph.template, 'scene:seam-wipe');
  assert.equal(segment(doc, 'SHOT').desc, 'mograph:seam-wipe');
  assert.deepEqual(segment(doc, 'SHOT').source_timerange, { start: 1_000_000, duration: 4_000_000 }, 'clamped to its source');
  assert.equal(segment(doc, 'SHOT').target_timerange.start, 5_000_000, 'the clamp never moves a clip');
  assert.equal(segment(doc, 'POP-1'), undefined, 'a segment the user deleted stays deleted');
  assert.deepEqual(segment(doc, 'A').target_timerange, { start: 0, duration: 4_000_000 }, 'face timing untouched');
  assert.equal(doctor(fx.project).errors, 0);

  const again = repairProject(fx.project, { processProbe: CLOSED });
  assert.deepEqual(again.repaired, { merged: 0, restored: 0, clamped: 0, unclamped: 0 }, 'repair is idempotent');
});

test('repair: without a ledger the history snapshots are the record; a relinked material is left alone', () => {
  const fx = fixture();
  applySpec(fx.project, { version: 1, name: 'meta', operations: [
    { op: 'material.patch', selector: { id: 'SCREEN' }, set: { capcutctl_origin: 'derived', derived_from_path: '/originals/screen.mov' } },
    { op: 'material.patch', selector: { id: 'FACE' }, set: { capcutctl_origin: 'capture' } },
  ] }, { processProbe: CLOSED });
  // A later no-op-ish write snapshots the draft WITH its metadata; then drop the ledger.
  applySpec(fx.project, patch('A', { clip: { alpha: 0.9 } }), { processProbe: CLOSED });
  fs.rmSync(path.join(fx.project, LEDGER_RELATIVE));

  const resaved = capcutResave(live(fx.project));
  resaved.materials.videos.find(m => m.id === 'FACE').path = path.join(fx.temp, 'other-take.mp4');
  fs.writeFileSync(path.join(fx.temp, 'other-take.mp4'), 'other');
  resaved.materials.videos = resaved.materials.videos.filter((m, i, all) => all.findIndex(x => x.id === m.id) === i);
  writeDraft(fx.project, resaved);

  repairProject(fx.project, { processProbe: CLOSED });
  const doc = live(fx.project);
  const screen = doc.materials.videos.find(m => m.id === 'SCREEN');
  assert.equal(screen.capcutctl_origin, 'derived');
  assert.equal(screen.derived_from_path, '/originals/screen.mov');
  assert.equal(doc.materials.videos.find(m => m.id === 'FACE').capcutctl_origin, undefined,
    'provenance of the old file is not stamped onto a material relinked to another one');
});

test('stage start repairs the copy, so a CapCut save before staging is fixed before the first write', () => {
  const fx = fixture();
  applySpec(fx.project, { version: 1, name: 'meta', operations: [
    { op: 'material.patch', selector: { id: 'SCREEN' }, set: { capcutctl_origin: 'capture' } },
  ] }, { processProbe: CLOSED });
  writeDraft(fx.project, capcutResave(live(fx.project)));

  const started = startStage(fx.project, { root: fx.stages });
  assert.ok(started.repaired.restored >= 1 && started.repaired.merged >= 1 && started.repaired.clamped >= 1, JSON.stringify(started.repaired));
  assert.equal(readJson(path.join(started.stage, 'draft_info.json')).materials.videos.find(m => m.id === 'SCREEN').capcutctl_origin, 'capture');
  commitStage(fx.project, { processProbe: CLOSED });
  assert.equal(doctor(fx.project).errors, 0);
});

async function cli(argv) {
  let out = '';
  const restore = setOutput(chunk => { out += String(chunk); return true; });
  try { await main(argv); } finally { restore(); }
  return JSON.parse(out);
}

test('cli: stage start → edits by project name → stage commit; doctor --fix repairs a resave', async () => {
  const fx = fixture();
  const previous = process.env.CAPCUTCTL_STAGE_DIR;
  process.env.CAPCUTCTL_STAGE_DIR = fx.stages;
  try {
    const at = ['--project', 'Hook Edit', '--root', fx.root];
    const started = await cli(['stage', 'start', ...at]);
    assert.ok(started.stage.startsWith(fx.stages));
    const spec = path.join(fx.temp, 'spec.json');
    fs.writeFileSync(spec, stableJson(patch('SHOT', { clip: { alpha: 0.25 } })));
    const applied = await cli(['apply', ...at, '--spec', spec]);
    assert.equal(applied.project, started.stage, 'the edit went to the stage by name, no --force-running needed');
    assert.equal(segment(live(fx.project), 'SHOT').clip.alpha, 1);
    assert.equal((await cli(['stage', 'status', ...at])).changed.includes('draft_info.json'), true);
    const committed = await cli(['stage', 'commit', ...at, '--force-running']);
    assert.equal(committed.committed, true);
    assert.equal(segment(live(fx.project), 'SHOT').clip.alpha, 0.25);

    writeDraft(fx.project, capcutResave(live(fx.project)));
    const report = await cli(['doctor', ...at, '--fix', '--json', '--force-running']);
    assert.equal(report.repair.committed, true);
    assert.ok(report.repair.merged >= 1 && report.repair.clamped >= 1);
    assert.equal(report.errors, 0);
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_STAGE_DIR; else process.env.CAPCUTCTL_STAGE_DIR = previous;
  }
});

test('a caption word can be corrected before and after stage commit, with the same path and without a conflict', async () => {
  const fx = fixture(), at = ['--project', 'Hook Edit', '--root', fx.root];
  const previous = process.env.CAPCUTCTL_STAGE_DIR;
  process.env.CAPCUTCTL_STAGE_DIR = fx.stages;
  const input = path.join(fx.temp, 'cues.json'), words = () => {
    const { doc } = loadWorkingDoc(resolveProject('Hook Edit', fx.root)), texts = new Map(doc.materials.texts.map(m => [m.id, JSON.parse(m.content).text]));
    return doc.tracks.at(-1).segments.map(s => texts.get(s.material_id));
  };
  try {
    fs.writeFileSync(input, JSON.stringify([{ id: 1, start: 0, end: 1, text: 'one' }, { id: 2, start: 1, end: 2, text: 'two' }]));
    const { file } = (await cli(['captions', ...at, '--cues', input, '--force-running'])).captions;
    const correct = async (from, to) => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`"${from}"`, `"${to}"`));
      const { captions } = await cli(['captions', ...at, '--replace', '--cues', file, '--force-running']);
      assert.equal(captions.file, file);
      assert.ok(!captions.toCorrectAWord.includes(fx.stages), captions.toCorrectAWord);
      assert.equal(words()[0], to);
    };
    const { stage } = await cli(['stage', 'start', ...at]);
    assert.equal(fs.existsSync(path.join(stage, '.capcutctl', 'captions.json')), false, 'one file for both');
    await correct('one', 'won');
    await correct('won', 'wan');
    const committed = await cli(['stage', 'commit', ...at, '--force-running']);
    assert.deepEqual([committed.committed, committed.conflicts, fs.existsSync(stage)], [true, [], false]);
    await correct('wan', 'one');
    assert.deepEqual(words(), ['one', 'two']);
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_STAGE_DIR; else process.env.CAPCUTCTL_STAGE_DIR = previous;
  }
});

test('loadWorkingDoc reads the draft as capcutctl wrote it; the live file is left as CapCut saved it', () => {
  const fx = fixture();
  applySpec(fx.project, { version: 1, name: 'meta', operations: [
    { op: 'material.patch', selector: { id: 'SCREEN' }, set: { capcutctl_mograph: { template: 'scene:seam-wipe', scene: true } } },
    { op: 'segment.patch', selector: { id: 'SHOT' }, set: { desc: 'mograph:seam-wipe' } },
    { op: 'segment.patch', selector: { id: 'POP-1' }, set: { desc: 'mograph:sfx:seam-wipe' } },
  ] }, { processProbe: CLOSED });
  writeDraft(fx.project, resave(live(fx.project)));
  const bytes = fs.readFileSync(path.join(fx.project, 'Timelines', 'TL', 'draft_info.json'), 'utf8');

  const { doc, restored } = loadWorkingDoc(fx.project);
  assert.equal(segment(doc, 'SHOT').desc, 'mograph:seam-wipe');
  assert.equal(segment(doc, 'POP-1').desc, 'mograph:sfx:seam-wipe');
  assert.equal(doc.materials.videos.find(m => m.id === 'SCREEN').capcutctl_mograph.template, 'scene:seam-wipe');
  assert.ok(restored.length >= 3, JSON.stringify(restored));
  assert.equal(fs.readFileSync(path.join(fx.project, 'Timelines', 'TL', 'draft_info.json'), 'utf8'), bytes, 'reading never writes');
  assert.equal(segment(live(fx.project), 'SHOT').desc, undefined);

  // Stripped, the wipe is an anonymous overlay; restored, the gate sees the seam-wipe scene.
  assert.deepEqual(graphicEvents(live(fx.project)).map(g => [g.kind, g.template]), [['overlay', null]]);
  assert.deepEqual(graphicEvents(doc).map(g => [g.kind, g.template, g.scene]), [['mograph', 'scene:seam-wipe', true]]);
});

test('no command passes by the staged copy: each one that takes a project asks resolveProject', async () => {
  // Such a marker names no staged copy. resolveProject refuses it before a command reads, draws or writes anything.
  const fx = fixture(), media = ['--media', fx.face];
  fs.mkdirSync(path.dirname(path.join(fx.project, STAGE_MARKER)), { recursive: true });
  writeDraft(path.join(fx.temp, 'no copy'), fx.doc);
  fs.writeFileSync(path.join(fx.project, STAGE_MARKER), stableJson({ version: 1, stage: path.join(fx.temp, 'no copy') }));
  const first = { oracle: ['capture'], 'check-export': media, reference: media, 'review-video': media, export: ['--out', path.join(fx.temp, 'film.mp4')] };
  // `cut` and `new` make a project with that name; `rm` removes and `variant` copies CapCut's own folder.
  const live = ['cut', 'new', 'rm', 'variant'];
  const commands = Object.entries(buildContract().commands).filter(([name, surface]) => surface.options.includes('--project') && !live.includes(name));
  assert.ok(commands.length > 50, `${commands.length} commands take a project`);
  for (const [name] of commands) {
    await assert.rejects(main([name, ...(first[name] || []), '--project', 'Hook Edit', '--root', fx.root]), { code: 'STAGE_MISMATCH' }, name);
  }
});

test('a printed command names a project that works, also from the staged copy', () => {
  const fx = fixture();
  const { stage } = startStage(fx.project, { root: fx.stages, repair: false });
  const text = gateText(gateReport(live(stage), { projectDir: stage })), named = [...text.matchAll(/--project '([^']+)'/g)].map(m => m[1]);
  assert.ok(named.length > 0 && !text.includes('--project NAME'), text);
  for (const name of named) assert.equal(resolveProject(name, fx.root), stage);
  assert.equal(projectName(path.join(DEFAULT_ROOT, 'Hook Edit')), 'Hook Edit', "in CapCut's own folder the name is enough");
});

test('CapCut open: the refusal names the staged copy first, and only where a copy helps', () => {
  const fx = fixture();
  const said = options => { try { assertCapcutClosed({ probe: RUNNING, exporting: () => null, ...options }); } catch (error) { return error.message; } return null; };
  assert.throws(() => applySpec(fx.project, patch('SHOT', { volume: 1 }), { processProbe: RUNNING }),
    error => error.code === 'CAPCUT_RUNNING' && error.message === said({ project: fx.project }));
  assert.ok(said({ project: fx.project }).includes(`capcutctl stage start --project '${fx.project}', then run this command again. Or close it`));
  assert.ok(!said({}).includes('stage start'), '`new`, `rm` and `stage commit` write to the library itself');
});

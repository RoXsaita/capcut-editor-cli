import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-guard-'));
process.env.CAPCUTCTL_STATE_DIR = state;
const { assertNoExportRunning, closeOwnCapcut, exportProblems, noteBuild, openCapcut, ownCapcut, processStart, repairMediaPanel, retireDeadLock, runningExport, staleMediaPanel, withExportTurn } = await import('../src/export-guard.mjs');
const { assertCapcutClosed } = await import('../src/core.mjs');
const { stageNative } = await import('../src/export.mjs');
const quiet = { sleep: async () => {}, note: () => {} };
const LOCK = path.join(state, 'export.lock'), OWNER = path.join(state, 'opened-capcut.json');

/** A fake Mac: which CapCut runs, since when, and whether it obeys a quit. */
function mac({ pid = null, obeysQuit = false, openDraft = null } = {}) {
  const m = { pid, openDraft, starts: { [pid]: 'mon' }, launched: 0, terminated: [] };
  m.deps = {
    status: () => ({ running: m.pid != null, pids: m.pid == null ? [] : [m.pid], openDraft: m.openDraft }),
    started: p => m.starts[p] ?? null,
    launch: () => { m.launched++; m.pid = '42'; m.starts[42] = 'tue'; },
    quit: () => { if (!obeysQuit) throw new Error('User canceled'); delete m.starts[m.pid]; m.pid = null; },
    terminate: p => { m.terminated.push(p); delete m.starts[p]; m.pid = null; },
    sleep: () => {}, settleMs: 0,
  };
  return m;
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-guard-p-'));
  const media = path.join(dir, 'Resources', 'CapcutctlMedia');
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(path.join(media, 'media__take.mp4'), 'x');
  const doc = { materials: { videos: [{ id: 'V', type: 'video', path: path.join(media, 'media__take.mp4') }], audios: [] },
    tracks: [{ type: 'video', segments: [{ id: 'S', material_id: 'V' }] }] };
  fs.writeFileSync(path.join(dir, 'draft_info.json'), JSON.stringify(doc));
  return { dir, media, doc };
}
const codes = (doc, dir, options = { freeBytes: 1e11 }) => exportProblems(doc, dir, options).map(p => p.code);

test('a CapCut the export started is ended even when it refuses the quit', () => {
  const m = mac();
  assert.equal(openCapcut('/p', m.deps), true);
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: true, ours: true });
  assert.deepEqual(m.terminated, ['42']);
  assert.equal(fs.existsSync(OWNER), false);
});

test('a CapCut the user opened is used but never quit or killed', () => {
  const m = mac({ pid: '7' });
  assert.equal(openCapcut('/p', m.deps), false);
  assert.equal(m.launched, 0);
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: false, ours: false });
  assert.deepEqual(m.terminated, []);
  assert.equal(m.pid, '7');
});

test('a leftover from an interrupted export is still ours; a recycled pid or another project is not', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  assert.equal(ownCapcut(m.deps).pid, '42');
  m.starts[42] = 'wed';
  assert.equal(ownCapcut(m.deps), null, 'same pid, another process');
  m.starts[42] = 'tue';
  m.openDraft = '/other/draft_info.json';
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: false, ours: false }, 'somebody opened another project in it');
  assert.deepEqual(m.terminated, []);
  assert.equal(ownCapcut(m.deps), null, 'and from then on it is theirs');
});

test('exports take turns, a dead holder is taken over, and --wait 0 refuses at once', async () => {
  const started = pid => (pid === process.pid ? 'me' : pid === 900 ? 'alive' : null);
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 901, started: 'long ago', project: 'Dead' }));
  assert.equal(await withExportTurn('A', async () => {
    assert.equal(JSON.parse(fs.readFileSync(LOCK, 'utf8')).project, 'A');
    return 5;
  }, { ...quiet, started }), 5);
  assert.equal(fs.existsSync(LOCK), false);

  fs.writeFileSync(LOCK, JSON.stringify({ pid: 900, started: 'alive', project: 'Busy' }));
  await assert.rejects(withExportTurn('A', async () => {}, { ...quiet, started, waitSeconds: 0 }), /EXPORT_BUSY: "Busy"/);
  assert.equal(fs.existsSync(LOCK), true, 'the other export keeps its lock');
  assert.throws(() => assertNoExportRunning({ started }), /EXPORT_BUSY/, 'and nobody closes CapCut under it');

  let polls = 0;
  await withExportTurn('A', async () => {}, { ...quiet, started, sleep: async () => { if (++polls === 2) fs.unlinkSync(LOCK); } });
  assert.equal(polls, 2);
  await assert.rejects(withExportTurn('A', async () => { throw new Error('boom'); }, { ...quiet, started }), /boom/);
  assert.equal(fs.existsSync(LOCK), false, 'a failed export frees the lock');
  assert.deepEqual(fs.readdirSync(state).filter(f => f.startsWith('export.lock')), []);
});

test('media CapCut would stop on is named before CapCut opens', () => {
  const { dir, media, doc } = project();
  assert.deepEqual(codes(doc, dir), []);
  assert.deepEqual(codes(doc, dir, { freeBytes: 2e9 }), ['EXPORT_DISK_LOW']);
  doc.materials.videos[0].type = 'photo';
  assert.deepEqual(codes(doc, dir), ['EXPORT_MEDIA_TYPE']);
  doc.materials.videos[0] = { id: 'V', type: 'video', path: path.join(media, 'gone.mp4') };
  assert.deepEqual(codes(doc, dir), ['EXPORT_MEDIA_MISSING']);
  doc.materials.videos.push({ id: 'OK', type: 'video', path: path.join(media, 'media__take.mp4') });
  doc.tracks[0].segments[0].material_id = 'OK';
  assert.deepEqual(codes(doc, dir), [], 'unused media does not matter');
});

test('a project without clips, or whose last build failed, is not exported', () => {
  const { dir, doc } = project();
  assert.deepEqual(codes({ ...doc, tracks: [] }, dir), ['EXPORT_PROJECT_EMPTY']);
  assert.deepEqual(codes({ ...doc, tracks: [{ type: 'text', segments: [{ id: 'T', material_id: 'X' }] }] }, dir), [], 'a title on black is a film too');
  noteBuild(dir, new Error('Cue 7 is bad\nmore'));
  const [problem] = exportProblems(doc, dir, { freeBytes: 1e11 });
  assert.equal(problem.code, 'EXPORT_BUILD_FAILED');
  assert.match(problem.message, /Cue 7 is bad\), so this is the version from before it.*--as-is/);
  assert.deepEqual(codes(doc, dir, { freeBytes: 1e11, asIs: true }), []);
  noteBuild(dir);
  assert.deepEqual(codes(doc, dir), [], 'a good build forgets it');
  noteBuild(dir, new Error('x'));
  fs.appendFileSync(path.join(dir, 'draft_info.json'), ' ');
  assert.deepEqual(codes(doc, dir), [], 'and so does any later change');
});

test('a build that failed in a staged copy is still known after the commit put the paths back', () => {
  const { dir } = project(), live = `${dir}-live`;
  noteBuild(dir, new Error('x'));
  const text = fs.readFileSync(path.join(dir, 'draft_info.json'), 'utf8').replaceAll(dir, live);
  fs.cpSync(dir, live, { recursive: true });
  fs.writeFileSync(path.join(live, 'draft_info.json'), text);
  fs.mkdirSync(path.join(live, 'Resources', 'CapcutctlMedia'), { recursive: true });
  assert.deepEqual(codes(JSON.parse(text), live), ['EXPORT_BUILD_FAILED']);
});

test('the disk advice names no folder to clear: CapCut keeps its sounds and effects next to its previews', () => {
  const { dir, doc } = project();
  const [low] = exportProblems(doc, dir, { freeBytes: 2e9 });
  assert.match(low.message, /2\.0 GB free/);
  assert.doesNotMatch(low.message, /Cache/i);
});

test('a write waits for the real export of another process, by its own lock and CapCut', () => {
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const before = process.env.CAPCUTCTL_ASSUME_RUNNING;
  process.env.CAPCUTCTL_ASSUME_RUNNING = '1';
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: other.pid, started: processStart(other.pid), project: 'Busy' }));
    fs.writeFileSync(OWNER, JSON.stringify({ pid: 'test', started: null }));
    let slept = 0;
    const open = { running: true, verified: true, pids: ['test'] }, closed = { running: false, verified: true, pids: [] };
    assert.equal(assertCapcutClosed({ probe: () => (slept ? closed : open), sleep: () => { slept++; } }).running, false);
    assert.equal(slept, 1);
    fs.rmSync(LOCK);
    assert.throws(() => assertCapcutClosed({ probe: () => open, sleep: () => { slept++; } }), { code: 'CAPCUT_RUNNING' });
    assert.equal(slept, 1, 'no export holds the lock: no waiting');
  } finally {
    other.kill();
    if (before == null) delete process.env.CAPCUTCTL_ASSUME_RUNNING; else process.env.CAPCUTCTL_ASSUME_RUNNING = before;
    fs.rmSync(LOCK, { force: true }); fs.rmSync(OWNER, { force: true });
  }
});

test('only another process with its own CapCut open counts as a running export', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  m.starts[900] = 'alive';
  assert.equal(runningExport(m.deps), null, 'no lock');
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 900, started: 'alive', project: 'Busy' }));
  assert.equal(runningExport(m.deps).project, 'Busy');
  assert.equal(runningExport({ ...m.deps, status: () => ({ running: true, pids: ['7'] }) }), null, 'a CapCut the user opened');
  fs.rmSync(LOCK); fs.rmSync(OWNER);
});

test('localize repairs the media panel: relink to the project copy, drop the unused, keep what is really missing', () => {
  const { dir, media, doc } = project();
  doc.materials.videos.push({ id: 'W', path: '/gone/used.mp4' }, { id: 'X', path: '/gone/unused.mov' });
  doc.tracks[0].segments.push({ id: 'T', material_id: 'W' });
  fs.writeFileSync(path.join(dir, 'draft_info.json'), JSON.stringify(doc));
  const meta = path.join(dir, 'draft_meta_info.json');
  const before = JSON.stringify({ draft_materials: [{ type: 0, value: ['/gone/take.mp4', '/gone/unused.mov', '/gone/used.mp4', './relative.mp4', '']
    .map(file_Path => ({ file_Path })) }] });
  fs.writeFileSync(meta, before);
  assert.equal(staleMediaPanel(dir).length, 3);
  assert.deepEqual(codes(doc, dir), ['EXPORT_MEDIA_MISSING', 'EXPORT_MEDIA_PANEL']);
  const plan = repairMediaPanel(dir, { dryRun: true });
  assert.equal(fs.readFileSync(meta, 'utf8'), before, 'a dry run writes nothing');
  assert.deepEqual(plan, { relinked: ['take.mp4'], dropped: ['unused.mov'], missing: ['/gone/used.mp4'] });
  repairMediaPanel(dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(meta, 'utf8')).draft_materials[0].value.map(v => v.file_Path),
    [path.join(media, 'media__take.mp4'), '/gone/used.mp4', './relative.mp4', '']);
  assert.equal(fs.readFileSync(`${meta}.bak_capcutctl`, 'utf8'), before);
});

test('a lost focus or a stuck Home is tried once more under a new name; anything after the confirm is not', () => {
  const names = [];
  const drive = errors => (name, stage) => { names.push(stage); if (errors.length) throw new Error(errors.shift()); return `/out/${stage}.mp4`; };
  assert.equal(stageNative('P', { drive: drive(['EXPORT_HOME_SCROLL_STUCK']), wait() {} }).staged, `/out/${names[1]}.mp4`);
  assert.notEqual(names[0], names[1]);
  assert.throws(() => stageNative('P', { drive: drive(['EXPORT_FOCUS_LOST', 'EXPORT_FOCUS_LOST']), wait() {} }), /FOCUS_LOST/);
  names.length = 0;
  assert.throws(() => stageNative('P', { drive: drive(['EXPORT_CONFIRM_FAILED']) }), /CONFIRM_FAILED/);
  assert.equal(names.length, 1);
});

test('a lock taken by another waiter in the meantime is handed back, not stolen', async () => {
  const started = pid => (pid === process.pid ? 'me' : pid === 900 ? 'alive' : null);
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 901, started: 'long ago', project: 'Dead' }));
  let swapped = false;
  // The other waiter wins between our read of the dead lock and our rename.
  const racing = pid => {
    if (pid === 901 && !swapped) { swapped = true; fs.writeFileSync(LOCK, JSON.stringify({ pid: 900, started: 'alive', project: 'Winner' })); return null; }
    return started(pid);
  };
  await assert.rejects(withExportTurn('A', async () => {}, { ...quiet, started: racing, waitSeconds: 0 }), /EXPORT_BUSY: "Winner"/);
  assert.equal(JSON.parse(fs.readFileSync(LOCK, 'utf8')).project, 'Winner');
  fs.unlinkSync(LOCK);
});

test('the lock of a living export never leaves its place: a third waiter would take a turn beside it', () => {
  const winner = JSON.stringify({ pid: 900, started: 'alive', project: 'Winner' }), kept = {};
  const started = pid => {
    if (pid === 901) fs.writeFileSync(LOCK, winner);      // the first waiter has its turn while we still ask about the dead one
    return pid === 900 ? 'alive' : null;
  };
  let away = false;
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 901, started: 'long ago', project: 'Dead' }));
  for (const name of ['renameSync', 'unlinkSync', 'rmSync']) {
    kept[name] = fs[name];
    fs[name] = (...args) => { const result = kept[name](...args); away ||= !fs.existsSync(LOCK); return result; };
  }
  try { assert.equal(retireDeadLock({ started }), null); } finally { Object.assign(fs, kept); }
  assert.equal(away, false);
  assert.equal(fs.readFileSync(LOCK, 'utf8'), winner);
  assert.equal(retireDeadLock({ started }).project, 'Winner');
  fs.writeFileSync(LOCK, '{"pid":');
  assert.equal(retireDeadLock({ started }), null);
  assert.equal(fs.existsSync(LOCK), false, 'half a file is the lock of nobody');
});

test('a CapCut that survives both the quit and the signal is reported open, without throwing', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  const stuck = { ...m.deps, terminate: () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); } };
  assert.deepEqual(closeOwnCapcut(stuck), { closed: false, ours: true, pid: '42' });
  fs.rmSync(OWNER);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-guard-'));
process.env.CAPCUTCTL_STATE_DIR = state;
const { assertNoExportRunning, buildProblem, closeOwnCapcut, exportProblems, firstOnHome, inCapcut, keepAwake, macReady, noteBuild, openCapcut, ownCapcut, processStart, repairMediaPanel, retireDeadLock, runningExport, staleMediaPanel, withExportTurn } = await import('../src/export-guard.mjs');
const { DEFAULT_ROOT, assertCapcutClosed, sleepSync } = await import('../src/core.mjs');
const { againAfterLock, stageNative } = await import('../src/export.mjs');
const quiet = { sleep: async () => {}, note: () => {} };
const LOCK = path.join(state, 'export.lock'), OWNER = path.join(state, 'opened-capcut.json'), SHORT = path.join(state, '.capcutctl', 'write.lock');

/** A fake Mac: which CapCut runs, since when, and whether it obeys a quit. */
function mac({ pid = null, obeysQuit = false } = {}) {
  const m = { pid, starts: { [pid]: 'mon' }, launched: 0, terminated: [], slept: 0 };
  m.deps = {
    status: () => ({ running: m.pid != null, pids: m.pid == null ? [] : [m.pid] }),
    started: p => m.starts[p] ?? null,
    launch: () => { m.launched++; m.pid = '42'; m.starts[42] = 'tue'; },
    quit: () => { if (!obeysQuit) throw new Error('User canceled'); delete m.starts[m.pid]; m.pid = null; },
    terminate: p => { m.terminated.push(p); delete m.starts[p]; m.pid = null; },
    sleep: ms => { m.slept += ms; },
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
  assert.deepEqual(openCapcut('/p', m.deps), { pid: '42', started: 'tue', by: process.pid });
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: true, ours: true });
  assert.deepEqual(m.terminated, ['42']);
  assert.equal(fs.existsSync(OWNER), false);
});

test('opening CapCut costs only the time until its process is there: no fixed wait', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  assert.ok(m.slept <= 100, `slept ${m.slept} ms`);
  closeOwnCapcut(m.deps);
});

test('after an export our CapCut is ended at once, without a quit its finished sheet would refuse', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  const deps = { ...m.deps, quit: () => assert.fail('asked CapCut to quit') };
  assert.deepEqual(closeOwnCapcut({ ...deps, exported: true }), { closed: true, ours: true });
  assert.deepEqual(m.terminated, ['42']);
});

test('closing waits until the process is gone: the next export starts a CapCut of its own', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  let looks = 0;
  const slow = { ...m.deps, terminate: () => {}, sleep: () => { if (++looks === 5) { delete m.starts[42]; m.pid = null; } } };
  assert.deepEqual(closeOwnCapcut({ ...slow, exported: true }), { closed: true, ours: true });
  assert.equal(looks, 5);
});

// 25 Dec 2026: an export ended its CapCut under the hands of its user.
test('at the end of an export a CapCut that somebody is in stays open, and is theirs from then on', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  assert.deepEqual(closeOwnCapcut({ ...m.deps, exported: true, front: () => 'com.lemon.lvoverseas' }), { closed: false, ours: false, theirs: true });
  assert.deepEqual([m.pid, m.terminated, ownCapcut(m.deps).theirs], ['42', [], true]);
  assert.deepEqual(closeOwnCapcut({ ...m.deps, front: () => 'com.apple.Safari' }), { closed: true, ours: true });
});

test('a CapCut the user opened is never quit or killed', () => {
  const m = mac({ pid: '7' });
  assert.equal(openCapcut('/p', m.deps), null);
  assert.equal(m.launched, 0);
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: false, ours: false });
  assert.deepEqual(m.terminated, []);
  assert.equal(m.pid, '7');
});

test('a CapCut that the user opens while the library is locked is not driven, and one that cannot start says so', () => {
  const m = mac(), looks = [];
  const late = { ...m.deps, status: () => { looks.push(1); if (looks.length === 2) m.pid = '7'; return m.deps.status(); } };
  assert.equal(openCapcut('/p', late), null);
  assert.equal(m.launched, 0);
  const none = { ...mac().deps, launch: () => { throw Object.assign(new Error('Command failed'), { stderr: 'Unable to find application\n' }); } };
  assert.throws(() => openCapcut('/p', none), { code: 'EXPORT_APP_CLOSED', exitCode: 2, message: /did not start \(Unable to find application\)\. Open it once by hand/ });
  assert.equal(fs.existsSync(OWNER), false);
});

test('macOS can refuse a start right after a CapCut has ended: one more try, but not over a CapCut that opened by then', () => {
  const busy = m => { const { launch } = m.deps; let asked = 0; return { ...m.deps, launch: () => { if (++asked === 1) throw Object.assign(new Error('Command failed'), { stderr: 'failed with error -600 for the application' }); launch(); } }; };
  const m = mac();
  assert.equal(openCapcut('/p', busy(m)).pid, '42');
  assert.ok(m.slept >= 1000, `slept ${m.slept} ms`);
  closeOwnCapcut(m.deps);
  const other = mac(), deps = busy(other);
  assert.equal(openCapcut('/p', { ...deps, sleep: () => { other.pid = '7'; } }), null);
  assert.equal(other.launched, 0);
  for (const [stderr, tries] of [['error -600', 2], ['Unable to find application', 1]]) {
    let asked = 0;
    const never = { ...mac().deps, launch: () => { asked++; throw Object.assign(new Error('x'), { stderr }); } };
    assert.throws(() => openCapcut('/p', never), { code: 'EXPORT_APP_CLOSED', message: new RegExp(`${stderr}\\)\\. Open it once by hand`) });
    assert.equal(asked, tries, stderr);
  }
});

test('a leftover of an interrupted export is ours to close; a recycled pid is not', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  assert.equal(ownCapcut(m.deps).pid, '42');
  m.starts[42] = 'wed';
  assert.equal(ownCapcut(m.deps), null, 'same pid, another process');
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: false, ours: false });
  assert.deepEqual(m.terminated, []);
  fs.rmSync(OWNER);
});

test('exports take turns, a dead holder is taken over, and --wait 0 refuses at once', async () => {
  const started = pid => (pid === process.pid ? 'me' : pid === 900 ? 'alive' : null);
  for (const [pid, why] of [[901, 'its process is gone'], [900, 'another program has its pid now']]) {
    fs.writeFileSync(LOCK, JSON.stringify({ pid, started: 'long ago', project: 'Dead' }));
    assert.equal(await withExportTurn('A', async () => {
      assert.deepEqual(JSON.parse(fs.readFileSync(LOCK, 'utf8')), { pid: process.pid, started: 'me', project: 'A' });
      return 5;
    }, { ...quiet, started, waitSeconds: 0 }), 5, why);
    assert.equal(fs.existsSync(LOCK), false);
  }

  fs.writeFileSync(LOCK, JSON.stringify({ pid: 900, started: 'alive', project: 'Busy' }));
  await assert.rejects(withExportTurn('A', async () => {}, { ...quiet, started, waitSeconds: 0 }), { code: 'EXPORT_BUSY', exitCode: 3, message: /"Busy"/ });
  assert.equal(fs.existsSync(LOCK), true, 'the other export keeps its lock');
  const open = { status: () => ({ running: true, pids: ['42'] }), started: pid => (String(pid) === '42' ? 'mon' : started(pid)) };
  assert.doesNotThrow(() => assertNoExportRunning(open), "the user's own CapCut may close: the export waits for just that");
  fs.writeFileSync(OWNER, JSON.stringify({ pid: '42', started: 'mon', by: 901 }));
  assert.doesNotThrow(() => assertNoExportRunning(open), 'so may the one that an export before it left behind');
  fs.writeFileSync(OWNER, JSON.stringify({ pid: '42', started: 'mon', by: 900 }));
  assert.throws(() => assertNoExportRunning(open), /EXPORT_BUSY/, 'and nobody closes the CapCut it exports from');
  fs.rmSync(OWNER);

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
  const problem = buildProblem(dir);
  assert.equal(problem.code, 'EXPORT_BUILD_FAILED');
  assert.match(problem.message, /Cue 7 is bad\), so this is the version from before it.*--as-is/);
  assert.equal(buildProblem(dir, true), null);
  noteBuild(dir);
  assert.equal(buildProblem(dir), null, 'a good build forgets it');
  const real = fs.realpathSync.native(dir), link = `${dir}-link`, draft = path.join(dir, 'draft_info.json');
  fs.symlinkSync(real, link);
  fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replaceAll(dir, real));
  noteBuild(real, new Error('x'));
  assert.equal(buildProblem(link).code, 'EXPORT_BUILD_FAILED', 'the project is the same, however its path is typed');
  const typed = path.join(path.dirname(real), path.basename(real).toUpperCase());
  noteBuild(real, new Error('x'));
  fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replaceAll(real, typed));
  assert.equal(buildProblem(real).code, 'EXPORT_BUILD_FAILED', 'also when a command wrote the path in the letters that it got');
  fs.appendFileSync(path.join(dir, 'draft_info.json'), ' ');
  assert.equal(buildProblem(dir), null, 'and so does any later change');
});

// A build writes the project in steps: an export in the middle took half of it.
test('a project that a build changes right now, or whose build was killed, is not exported', () => {
  const { dir } = project(), note = path.join(dir, '.capcutctl', 'build-failed.json');
  noteBuild(dir, null, { running: true });
  fs.appendFileSync(path.join(dir, 'draft_info.json'), ' ');           // its first step
  for (const asIs of [false, true]) {
    const problem = buildProblem(dir, asIs);
    assert.equal(problem.code, 'EXPORT_BUILD_RUNNING');
    assert.match(problem.message, new RegExp(`pid ${process.pid}, .*Run the same export when it has ended`));
  }
  const written = JSON.parse(fs.readFileSync(note, 'utf8'));
  // Killed: its pid is another program now, or nobody, also when `ps` could not say when it started.
  for (const dead of [{ started: 'long ago' }, { pid: 99999999, started: null }]) {
    fs.writeFileSync(note, JSON.stringify({ ...written, ...dead }));
    const killed = buildProblem(dir);
    assert.equal(killed.code, 'EXPORT_BUILD_FAILED');
    assert.match(killed.message, /did not end .*it was stopped, or it still runs in a sandbox.*Build again, or export it as it is with --as-is/);
    assert.equal(buildProblem(dir, true), null);
  }
  noteBuild(dir);
  assert.equal(buildProblem(dir), null);
});

test('a project in which nothing can be heard stops before CapCut opens', () => {
  const { dir, doc } = project();
  const [clip] = doc.tracks[0].segments;
  clip.volume = 0;
  const [problem] = exportProblems(doc, dir, { freeBytes: 1e11 });
  assert.equal(problem.code, 'EXPORT_NO_SOUND');
  assert.match(problem.message, /--as-is/);
  assert.deepEqual(codes(doc, dir, { freeBytes: 1e11, asIs: true }), []);
  doc.tracks.push({ type: 'audio', segments: [{ id: 'VO', material_id: 'A', volume: 0.4 }] });
  doc.materials.audios.push({ id: 'A', type: 'extract_music', path: path.join(dir, 'Resources', 'CapcutctlMedia', 'media__take.mp4') });
  assert.deepEqual(codes(doc, dir), [], 'a voice on its own track, over muted pictures, is the usual edit');
  doc.tracks.pop();
  clip.volume = 1;
  assert.deepEqual(codes(doc, dir), []);
  Object.assign(clip, { volume: 0, common_keyframes: [{ property_type: 'KFTypeVolume', keyframe_list: [{ time_offset: 0, values: [1] }] }] });
  assert.deepEqual(codes(doc, dir), [], 'volume keyframes play over a clip that is set to 0');
});

test('a build that failed in a staged copy is still known after the commit put the paths back', () => {
  const { dir } = project(), live = `${dir}-live`;
  noteBuild(dir, new Error('x'));
  const text = fs.readFileSync(path.join(dir, 'draft_info.json'), 'utf8').replaceAll(dir, live);
  fs.cpSync(dir, live, { recursive: true });
  fs.writeFileSync(path.join(live, 'draft_info.json'), text);
  assert.equal(buildProblem(live).code, 'EXPORT_BUILD_FAILED');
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
    fs.writeFileSync(OWNER, JSON.stringify({ pid: 'test', started: null, by: other.pid }));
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
  const own = openCapcut('/p', m.deps);
  m.starts[900] = 'alive';
  assert.equal(runningExport(m.deps), null, 'no lock');
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 900, started: 'alive', project: 'Busy' }));
  assert.equal(runningExport(m.deps), null, 'that export only waits: this CapCut is of another one, and will not close by itself');
  fs.writeFileSync(OWNER, JSON.stringify({ ...own, by: 900 }));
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

test('the typed name says that nobody has checked the film; a failure keeps its own code and what CapCut showed', async () => {
  let asked = null;
  const answer = output => async args => { asked = args; return JSON.stringify({ output: output(args[2]), steps: { home: 900 }, quiet: true }); };
  const { staged, steps, quiet: behind } = await stageNative('P', { drive: answer(stage => `/out/${stage}.mp4`) });
  assert.match(staged, /^\/out\/capcutctl-unchecked-[0-9a-f]{16}\.mp4$/);
  assert.deepEqual([steps, behind], [{ home: 900 }, true]);
  assert.deepEqual([...asked.slice(0, 2), asked[3]], ['export', 'P', '--dump']);
  for (const other of [() => '/out/P.mp4', stage => `${stage}.mp4`, stage => `/out/${stage}.mov`, () => undefined]) {
    await assert.rejects(stageNative('P', { drive: answer(other) }), { code: 'EXPORT_BAD_STAGE_PATH', message: /Nothing was published\. Export again\./ });
  }
  await assert.rejects(stageNative('P', { drive: async ([, , , , file]) => {
    fs.writeFileSync(file, 'AXWindow [Link media]');
    throw Object.assign(new Error('EXPORT_POINT_OCCLUDED: Link media is over the project card'), { code: 'EXPORT_POINT_OCCLUDED', exitCode: 3 });
  } }), error => {
    assert.equal(error.code, 'EXPORT_POINT_OCCLUDED');
    assert.match(error.message, /over the project card$/);
    assert.equal(fs.readFileSync(error.details.screen, 'utf8'), 'AXWindow [Link media]');
    assert.equal(fs.statSync(error.details.screen).mode & 0o777, 0o600, 'it can hold the names of projects');
    return true;
  });
});

// The bridge says what it saw. An agent reads only that, so each stop names one way out: its own, or one from the table.
test('each stop of the bridge names what to do next, once', async () => {
  const flow = ['flow', 'export'].map(name => fs.readFileSync(new URL(`../src/native/${name}.swift`, import.meta.url), 'utf8')).join('\n');
  const says = new Map([...flow.matchAll(/Stop\("(EXPORT_[A-Z_]+)", (?:"((?:[^"\\]|\\.)*)")?/g)].map(([, code, text = '']) => [code, text]));
  assert.ok(says.size >= 14, [...says.keys()].join());
  for (const [code, text] of says) {
    if (['EXPORT_USAGE', 'EXPORT_FAILED', 'EXPORT_ACCESSIBILITY_REQUIRED'].includes(code)) continue;       // not from the steps of an export
    const error = await stageNative('/drafts/P', { drive: async () => { throw Object.assign(new Error(`${code}: ${text}`), { code }); } }).catch(reason => reason);
    const steps = error.message.match(/[Ee]xport again|Run the same export later|choose Export and read it|once by hand in the Export window|to mp4 once by hand/g) || [];
    assert.equal(steps.length, 1, error.message);
  }
});

/** A Mac whose state changes with every look; `now` moves one second per look. */
function waiting(looks, options = {}) {
  let i = 0;
  const notes = [], at = () => looks[Math.min(i, looks.length - 1)];
  const m = { notes, woken: 0, run: () => macReady({ deadline: 60, now: () => i, note: text => notes.push(text),
    check: async () => ({ accessibility: true, locked: false, recorded: false, asleep: false, front: '', ...at(), ...(m.woken ? { asleep: false } : {}) }),
    status: () => ({ running: Boolean(at().capcut), pids: at().capcut ? [at().capcut] : [] }),
    wake: () => { m.woken++; }, sleep: async () => { i++; }, ...options }) };
  return m;
}

test('an export waits for the screen, a recording and the CapCut somebody works in, and says each once', async () => {
  const m = waiting([{ locked: true }, { locked: true }, { recorded: true }, { recorded: true }, { capcut: 7 }, { capcut: 7 }, {}]);
  await m.run();
  assert.equal(m.notes.length, 3);
  assert.match(m.notes[0], /^waiting: the Mac is locked$/);
  assert.match(m.notes[1], /^waiting: the screen is being recorded or shared$/);
  assert.match(m.notes[2], /^waiting: CapCut is open and somebody may be working in it .*`capcutctl close`/);
  const free = waiting([{}]);
  await free.run();
  assert.deepEqual(free.notes, [], 'a free Mac is not waited for');
});

test('a closed laptop is named, and the display stays awake only as long as the export', async () => {
  const m = waiting([{ locked: true, lid: 'closed' }, {}]);
  await m.run();
  assert.deepEqual(m.notes, ["waiting: the laptop's lid is closed"]);
  const child = new EventEmitter();
  child.unref = () => {}; child.kill = () => { child.killed = true; };
  const stop = keepAwake({ start: () => child });
  child.emit('error', new Error('no caffeinate on this Mac'));
  assert.equal(child.killed, undefined);
  stop();
  assert.equal(child.killed, true);
});

// 25 Dec 2026: the CapCut of a killed export was ended before the wait began, while its user worked in it.
test('the CapCut of an interrupted export is closed once the Mac is free, but never the one that was in front', async () => {
  const front = 'com.lemon.lvoverseas', m = mac({ pid: '42' });
  /** One export on a Mac with that CapCut: when it closed it, or how it ended. */
  const next = async looks => {
    let i = 0, closed = null;
    const error = await macReady({ ...m.deps, deadline: 5, now: () => i, note: () => {}, sleep: async () => { i++; },
      check: async () => ({ accessibility: true, front: '', ...looks[Math.min(i, looks.length - 1)] }),
      close: () => { closed = i; return closeOwnCapcut(m.deps); } }).then(() => null, reason => reason);
    return { closed, error };
  };
  const left = () => { m.pid = '42'; m.starts[42] = 'tue'; fs.writeFileSync(OWNER, JSON.stringify({ pid: '42', started: 'tue', by: 901 })); };
  left();
  assert.deepEqual(await next([{ locked: true }, { recorded: true }, {}]), { closed: 2, error: null }, 'not while the Mac is locked or recorded');
  left();
  const used = await next([{ front }, { front: 'com.apple.Safari' }]);
  assert.deepEqual([used.closed, used.error.code, used.error.exitCode], [null, 'EXPORT_CAPCUT_IN_USE', 3], 'also not when its user looks at another app for a moment');
  assert.match(used.error.message, /`capcutctl close`/);
  assert.equal((await next([{}])).error.code, 'EXPORT_CAPCUT_IN_USE', 'and not by the next export either');
  assert.deepEqual(closeOwnCapcut(m.deps), { closed: true, ours: true }, '`capcutctl close` still ends it, when somebody asks for that');
});

test('an export interrupted by a lock starts again by itself; any other failure does not', async () => {
  const failing = (codes, tries = []) => ({ tries, once: async () => {
    tries.push(1);
    const code = codes[tries.length - 1];
    if (code) throw Object.assign(new Error(code), { code });
    return 'video';
  } });
  const locked = failing(['EXPORT_SESSION_LOCKED', 'EXPORT_SESSION_LOCKED']);
  assert.equal(await againAfterLock(locked.once, { deadline: 10, now: () => 0 }), 'video');
  assert.equal(locked.tries.length, 3);
  const late = failing(['EXPORT_SESSION_LOCKED']);
  await assert.rejects(againAfterLock(late.once, { deadline: 10, now: () => 10 }), /EXPORT_SESSION_LOCKED/);
  const other = failing(['EXPORT_FOCUS_LOST']);
  await assert.rejects(againAfterLock(other.once, { deadline: 10, now: () => 0 }), /EXPORT_FOCUS_LOST/);
  assert.equal(late.tries.length + other.tries.length, 2);
});

test('a sleeping display is woken when nothing else is in the way, and never on a locked Mac', async () => {
  const m = waiting([{ asleep: true, recorded: true }, { asleep: true, capcut: 7 }, { asleep: true }]);
  await m.run();
  assert.deepEqual([m.woken, m.notes.length], [1, 2]);
  const locked = waiting([{ asleep: true, locked: true }, { asleep: true, locked: true }, {}]);
  await locked.run();
  assert.equal(locked.woken, 0);
});

test('past the deadline a lock, a recording and an open CapCut are errors that mean "not now"', async () => {
  const later = /Nothing was exported\. Run the same export later, or with a longer --wait SECONDS\.$/;
  await assert.rejects(waiting([{ recorded: true }], { deadline: 5 }).run(), { code: 'EXPORT_SCREEN_RECORDED', exitCode: 3, message: later });
  await assert.rejects(waiting([{ locked: true }], { deadline: 5 }).run(), { code: 'EXPORT_SESSION_LOCKED', exitCode: 3, message: later });
  await assert.rejects(waiting([{ capcut: 7 }], { deadline: 5 }).run(), { code: 'EXPORT_CAPCUT_IN_USE', exitCode: 3, message: later });
  await assert.rejects(waiting([{ accessibility: false }]).run(), { exitCode: 2, message: /EXPORT_ACCESSIBILITY_REQUIRED.*System Settings/ });
});

test('the project to export becomes the first card on Home, and nothing else in the library changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-home-'));
  const library = path.join(root, 'root_meta_info.json');
  const store = ['New', 'Old', 'Older'].map((name, i) => ({ draft_name: name, draft_fold_path: path.join(root, name), tm_draft_modified: 3000 - i }));
  fs.writeFileSync(library, JSON.stringify({ all_draft_store: store, root_path: root }));
  assert.equal(firstOnHome(path.join(root, 'Nobody')), false, 'a project the library does not hold');
  assert.equal(firstOnHome(path.join(root, 'New')), true);
  assert.equal(fs.existsSync(`${library}.bak_capcutctl`), false, 'already first: nothing is written');
  assert.equal(firstOnHome(path.join(root, 'Older'), { now: () => 5 }), true);
  const after = JSON.parse(fs.readFileSync(library, 'utf8'));
  assert.deepEqual(after.all_draft_store.map(e => e.tm_draft_modified), [3000, 2999, 5000]);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${library}.bak_capcutctl`, 'utf8')).all_draft_store, store);
});

test('CapCut can open a project of its drafts folder only: a backup with its library file is none, nor is one in the recycle bin', () => {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-root-')), chosen = path.join(at, 'chosen'), backup = path.join(at, 'backup'), bin = path.join(chosen, '.recycle_bin');
  for (const [folder, listed] of [[chosen, chosen], [backup, chosen], [bin, bin]]) {
    fs.mkdirSync(path.join(folder, 'Take One'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'root_meta_info.json'), JSON.stringify({ all_draft_store: [{ draft_fold_path: path.join(listed, 'Take One') }] }));
  }
  assert.equal(inCapcut(path.join(DEFAULT_ROOT, 'Take One')), true, 'the usual folder');
  assert.equal(inCapcut(path.join(chosen, 'Take One')), true, 'one that its user chose in CapCut');
  assert.equal(inCapcut(path.join(backup, 'Take One')), false);
  assert.equal(inCapcut(path.join(bin, 'Take One')), false, 'the bin has a library of its own');
  assert.equal(inCapcut(path.join(at, 'Take One')), false);
});

// `new` changes the same file. A project that was made between our look and our write left CapCut's list.
test("a project that another command adds at the same moment stays in CapCut's list", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-home-')), library = path.join(root, 'root_meta_info.json');
  const entry = (name, time) => ({ draft_name: name, draft_fold_path: path.join(root, name), tm_draft_modified: time });
  const names = () => JSON.parse(fs.readFileSync(library, 'utf8')).all_draft_store.map(e => e.draft_name);
  fs.writeFileSync(library, JSON.stringify({ all_draft_store: [entry('A', 30), entry('B', 20)] }));
  const [core, native] = ['core', 'native'].map(name => JSON.stringify(new URL(`../src/${name}.mjs`, import.meta.url).href));
  const other = spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs';
    const { withProjectLock, sleepSync } = await import(${core}), { STATE_DIR } = await import(${native});
    withProjectLock(STATE_DIR(), () => {
      fs.writeFileSync(${JSON.stringify(path.join(root, 'locked'))}, '');
      sleepSync(400);
      fs.writeFileSync(${JSON.stringify(library)}, ${JSON.stringify(JSON.stringify({ all_draft_store: [entry('A', 30), entry('B', 20), entry('New', 40)] }))});
    });`], { stdio: 'inherit' });
  for (let i = 0; i < 200 && !fs.existsSync(path.join(root, 'locked')); i++) sleepSync(25);
  assert.equal(firstOnHome(path.join(root, 'B')), true);
  assert.deepEqual(names(), ['A', 'B', 'New']);
  other.kill();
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

test('a waiting export waits as long as it was told, also when a dead lock cannot be taken away at once', async () => {
  // A command that died in the first moment left the short lock empty, so nobody knows if it still works.
  fs.mkdirSync(path.dirname(SHORT), { recursive: true });
  fs.writeFileSync(SHORT, '');
  const dead = JSON.stringify({ pid: 901, started: 'long ago', project: 'Dead' }), started = pid => (pid === process.pid ? 'me' : null), notes = [];
  fs.writeFileSync(LOCK, dead);
  await assert.rejects(withExportTurn('A', async () => {}, { ...quiet, started, waitSeconds: 0 }),
    error => error.code === 'EXPORT_BUSY' && error.details.project === 'Dead' && error.details.lock.includes(SHORT));
  assert.equal(fs.readFileSync(LOCK, 'utf8'), dead);
  const turn = withExportTurn('A', async () => 'my turn', { started, note: text => notes.push(text), sleep: async () => fs.rmSync(SHORT) });
  assert.equal(await turn, 'my turn');
  assert.deepEqual(notes, ['waiting for the export of "Dead" to finish']);
});

test('what is in the place of the lock: a link that leads nowhere goes away, a file that nobody can read stays', () => {
  const started = () => null;
  fs.symlinkSync(path.join(state, 'gone'), LOCK);
  assert.equal(retireDeadLock({ started }), null);
  assert.equal(fs.lstatSync(LOCK, { throwIfNoEntry: false }), undefined);
  fs.writeFileSync(LOCK, '{}', { mode: 0o000 });
  assert.throws(() => retireDeadLock({ started }), { code: 'EACCES' }, 'no lock at all would be a wait at full speed');
  fs.rmSync(LOCK);
});

test('a sandbox starts no `ps`: an export is not dead because nobody can look', () => {
  const alive = JSON.stringify({ pid: process.pid, started: processStart(process.pid), project: 'Alive' }), { PATH } = process.env;
  const { dir } = project();
  fs.writeFileSync(LOCK, alive);
  assert.equal(processStart(spawnSync('true').pid), null, 'a program that ended');
  process.env.PATH = state;
  try {
    noteBuild(dir, null, { running: true });
    assert.equal(buildProblem(dir).code, 'EXPORT_BUILD_FAILED', 'a build works there, and no export takes its half-written project');
    assert.throws(() => processStart(process.pid), { code: 'PROCESS_LIST_REFUSED' });
    assert.throws(() => retireDeadLock(), { code: 'PROCESS_LIST_REFUSED' });
    assert.equal(fs.readFileSync(LOCK, 'utf8'), alive);
    fs.writeFileSync(LOCK, alive.replace(process.pid, process.ppid));
    assert.equal(runningExport({ status: () => ({ pids: [] }) }), null, 'an open CapCut then refuses the write');
    assert.throws(() => assertNoExportRunning(), { code: 'PROCESS_LIST_REFUSED' }, 'and nobody closes a CapCut that may be in an export');
  } finally { process.env.PATH = PATH; }
  fs.rmSync(LOCK);
});

test('a full Mac that starts no `ps` for a moment is asked again, a sandbox is not', () => {
  const failing = (code, times) => () => { if (times-- > 0) throw Object.assign(new Error(code), { code }); return 'then\n'; };
  for (const code of ['EAGAIN', 'ENOMEM']) assert.equal(processStart(1, { ask: failing(code, 2) }), 'then', 'one such moment ended an export, and its film was lost');
  assert.throws(() => processStart(1, { ask: failing('EAGAIN', 9), tries: 1 }), { code: 'PROCESS_LIST_REFUSED' });
  assert.throws(() => processStart(1, { ask: failing('EPERM', 1) }), { code: 'PROCESS_LIST_REFUSED' });
});

test('the lock of a living export never leaves its place: a third waiter would take a turn beside it', () => {
  const winner = JSON.stringify({ pid: 900, started: 'alive', project: 'Winner' }), kept = {};
  const started = pid => {
    if (pid === 901) fs.writeFileSync(LOCK, winner);      // the first waiter has its turn while we still ask about the dead one
    return pid === 900 ? 'alive' : null;
  };
  let away = null;      // at the moment when the lock leaves its place: is the short lock ours?
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 901, started: 'long ago', project: 'Dead' }));
  for (const name of ['renameSync', 'unlinkSync', 'rmSync']) {
    kept[name] = fs[name];
    fs[name] = (...args) => { const result = kept[name](...args); if (!fs.existsSync(LOCK)) away ??= fs.existsSync(SHORT); return result; };
  }
  try {
    assert.equal(retireDeadLock({ started }), null);
    assert.equal(away, null);
    assert.equal(fs.readFileSync(LOCK, 'utf8'), winner);
    assert.equal(retireDeadLock({ started }).project, 'Winner');
    fs.writeFileSync(LOCK, '{"pid":');
    assert.equal(retireDeadLock({ started }), null);
  } finally { Object.assign(fs, kept); }
  assert.equal(fs.existsSync(LOCK), false, 'half a file is the lock of nobody');
  assert.equal(away, true, 'two that take it away at the same time could take the lock of a third one');
});

test('a CapCut that survives both the quit and the signal is reported open, without throwing', () => {
  const m = mac();
  openCapcut('/p', m.deps);
  const stuck = { ...m.deps, terminate: () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); } };
  assert.deepEqual(closeOwnCapcut(stuck), { closed: false, ours: true, pid: '42' });
  fs.rmSync(OWNER);
});

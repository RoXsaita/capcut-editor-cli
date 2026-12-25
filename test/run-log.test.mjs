/**
 * The log of runs that ended badly (src/run-log.mjs) and what `preflight` makes of it (src/health.mjs).
 * Every test has its own state folder. `export` is never started here: a stand-in process takes its name.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { stageDirFor } from '../src/stage.mjs';
import { writeCliProject } from './helpers/cli-project.mjs';
import { tmpDir } from './helpers/tmp.mjs';

const CLI = fileURLToPath(new URL('../bin/capcutctl.mjs', import.meta.url));
const RUN_LOG = new URL('../src/run-log.mjs', import.meta.url).href;
const DAY = 86_400_000;
const ago = days => new Date(Date.now() - days * DAY).toISOString();

/** A home of its own, with one project, and the ways to start something in it. */
function box({ name = 'project' } = {}) {
  const home = tmpDir('capcutctl-log-'), state = path.join(home, 'state'), drafts = path.join(home, 'drafts');
  const log = path.join(state, 'log.jsonl');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(home, 'take.mp4'), 'x');
  const project = writeCliProject(drafts, path.join(home, 'take.mp4'), { segments: ['A', 'B'], name });
  const env = { ...process.env, HOME: home, CAPCUTCTL_STATE_DIR: state, CAPCUTCTL_STAGE_DIR: path.join(state, 'stage') };
  const b = { home, state, drafts, project, env, log,
    cli: (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' }),
    /** The hook of bin/capcutctl.mjs around another program: `argv` is what the tool was called with. */
    standIn: (argv, body) => ['--input-type=module', '-e',
      `import { watchRun } from ${JSON.stringify(RUN_LOG)};\nconst failed = watchRun(${JSON.stringify(argv)});\n${body}`],
    run: (argv, body) => spawnSync(process.execPath, b.standIn(argv, body), { env, encoding: 'utf8' }),
    atOnce: (count, ...args) => Promise.all(Array.from({ length: count }, () => new Promise(done => {
      spawn(process.execPath, [CLI, ...args], { env, stdio: 'ignore' }).on('exit', done);
    }))),
    write: (...lines) => fs.appendFileSync(log, lines.map(line => `\n${JSON.stringify(line)}`).join('')),
    lines: (file = log) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(text => JSON.parse(text)) : []),
    /** health.mjs on this state folder. The Mac around it is a healthy one, unless the test says otherwise. */
    async health(options = {}) {
      Object.assign(process.env, { CAPCUTCTL_STATE_DIR: state, CAPCUTCTL_STAGE_DIR: env.CAPCUTCTL_STAGE_DIR });
      const module = await import('../src/health.mjs');
      const report = () => module.health({ statfs: () => ({ bavail: 1e9, bsize: 1000 }), ...options });
      return { ...report(), text: () => module.healthText(report()).join('\n'), brief: (checks = []) => module.briefText({ checks, health: report() }) };
    } };
  return b;
}

test('a run that ends badly leaves one line with its kind; a good run leaves none', () => {
  const b = box(), at = ['--root', b.drafts, '--project', 'project'];
  assert.equal(b.cli('help').status, 0);
  assert.equal(b.cli('doctor', ...at).status, 0);
  assert.deepEqual(b.lines(), []);
  const cases = [
    [['split', ...at, '--segment', 'A'], { cmd: 'split', kind: 'usage', code: 'UNKNOWN_OPTION', exit: 2 }, /^Unknown … option: --segment\. Did you mean --segments\?/],
    [['split', ...at, '--at'], { cmd: 'split', kind: 'usage', code: undefined, exit: 2 }, /^Missing value for --at\.$/],
    [['preflight', 'extra'], { cmd: 'preflight', kind: 'usage', code: undefined, exit: 2 }, /positional/],
    [['layout', 'broll', ...at, '--at', '0'], { cmd: 'layout broll', kind: 'usage', code: undefined, exit: 2 }, /requires --row/],
    [['doctor', '--root', b.drafts, '--project', 'other'], { cmd: 'doctor', kind: 'refused', code: 'PROJECT_NOT_FOUND', exit: 2 }, /^CapCut project not found: …$/],
    [['split', ...at, '--at', '1'], { cmd: 'split', kind: 'busy', code: 'CAPCUT_RUNNING', exit: 3 }, /CapCut/],
    [['stage', 'commit', ...at], { cmd: 'stage commit', kind: 'refused', code: 'NO_STAGE', exit: 2 }, /^No active stage for …/],
    [['gate', ...at], { cmd: 'gate', kind: 'verdict', code: undefined, exit: 1 }, null],
    [['split', ...at, '--segment', 'x'.repeat(40_000)], { cmd: 'split', kind: 'usage', code: 'UNKNOWN_OPTION', exit: 2 }, null],      // too long to search for
    [['init-spec', '--output', path.join(b.home, 'none', 'spec.json')], { cmd: 'init-spec', kind: 'crash', code: 'ENOENT', exit: 1 }, /^no such file or directory, open …$/],
  ];
  for (const [index, [args, expected, message]] of cases.entries()) {
    assert.equal(b.cli(...args).status, expected.exit, args.join(' '));
    const lines = b.lines(), { cmd, kind, code, exit, msg } = lines.at(-1) || {};
    assert.equal(lines.length, index + 1, `one line for: ${args.join(' ')}`);
    assert.deepEqual({ cmd, kind, code, exit }, expected);
    if (message) assert.match(msg, message); else assert.equal(msg, undefined);
  }
  const line = b.lines().at(-1);
  assert.match(line.where, /^cli\.mjs:\d+$/, 'a crash names its place');
  assert.equal(b.lines().find(({ code }) => code === 'NO_STAGE').fix, 'capcutctl stage start --project NAME', 'the command that the message names');
  assert.ok(Date.now() - Date.parse(line.at) < 60_000 && line.secs >= 0 && line.v, JSON.stringify(line));
  assert.equal(fs.statSync(b.log).mode & 0o777, 0o600);
});

test('every way out is seen: a timer that throws, a lost promise, process.exit, an exit code that was only set', () => {
  const b = box();
  for (const [body, exit, kind] of [
    ['setTimeout(() => { null.name; }, 1);', 1, 'crash'],
    ['Promise.reject(new TypeError("Cannot read properties of null"));', 1, 'crash'],
    ['process.exit(3);', 3, 'verdict'],
    ['process.exitCode = 1;', 1, 'verdict'],
    ['process.exitCode = 143;', 143, 'killed'],        // a Python child that was stopped with us
  ]) {
    assert.equal(b.run(['gate'], body).status, exit, body);
    assert.deepEqual((({ cmd, kind, exit }) => ({ cmd, kind, exit }))(b.lines().at(-1) || {}), { cmd: 'gate', kind, exit }, body);
  }
  assert.equal(b.lines().length, 5);
  assert.match(b.lines()[0].msg, /^Cannot read properties of null/);
  for (const [code, kind] of [['TRACK_REQUIRED', 'usage'], ['EXPORT_ACCESSIBILITY_REQUIRED', 'refused'], ['EXPORT_BUSY', 'busy'], ['EXPORT_POINT_OCCLUDED', 'busy'], ['EXPORT_FOCUS_LOST', 'busy'], ['EXPORT_BUILD_RUNNING', 'busy'], ['EXPORT_WRONG_PROJECT', 'refused'], ['EXPORT_WINDOW_IN_WAY', 'refused'], ['LOCKED', 'busy']]) {
    b.run(['add'], `failed(Object.assign(new Error('x'), { name: 'CapcutError', code: '${code}' })); process.exitCode = 2;`);
    assert.equal(b.lines().at(-1).kind, kind, code);
  }
  assert.deepEqual(fs.readdirSync(b.state), ['log.jsonl'], 'no run file stays behind');
});

test('a signal still ends a waiting command at once, and the next command writes the line, one time', async () => {
  const b = box(), wait = `import { spawnSync } from 'node:child_process'; console.log('ready'); spawnSync('sleep', ['20']);`;
  const start = async () => {
    const child = spawn(process.execPath, b.standIn(['cut', '--into', 'project'], wait), { env: b.env, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    const ended = new Promise(done => child.on('exit', (code, signal) => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* its `sleep` is gone already */ }
      done(signal);
    }));
    await Promise.race([new Promise(done => child.stdout.once('data', done)), ended.then(() => assert.fail('the program did not start'))]);
    return { child, ended };
  };
  for (const [index, signal] of ['SIGTERM', 'SIGKILL'].entries()) {
    const { child, ended } = await start(), since = Date.now();
    child.kill(signal);
    assert.equal(await ended, signal);
    assert.ok(Date.now() - since < 10_000, 'the command did not wait for its child');
    b.cli('help'); b.cli('help');
    assert.equal(b.lines().length, index + 1);
    assert.deepEqual((({ cmd, kind }) => ({ cmd, kind }))(b.lines().at(-1)), { cmd: 'cut', kind: 'killed' });
  }
  const { child, ended } = await start();
  b.cli('help');
  assert.ok(fs.existsSync(path.join(b.state, `run-${child.pid}.json`)), 'a run that still works is left alone');
  assert.equal(b.lines().length, 2);
  child.kill();
  await ended;
  // The number of a run that died long ago can belong to another program now, here: to this test.
  fs.writeFileSync(path.join(b.state, `run-${process.pid}.json`), JSON.stringify({ at: ago(2), cmd: 'export' }));
  b.cli('help');
  assert.deepEqual(b.lines().slice(2).map(line => line.cmd).sort(), ['cut', 'export']);
});

test('`capcutctl … | head` is no failure: the reader left', () => {
  const b = box();
  const run = spawnSync('/bin/sh', ['-c', '"$0" "$1" contract | true', process.execPath, CLI], { env: b.env, encoding: 'utf8' });
  assert.equal(run.stderr, '');
  assert.deepEqual(b.lines(), []);
});

test('an export logs its good runs too, and nothing else does', () => {
  const b = box();
  b.run(['export', '--project', 'project', '--out', 'a.mp4'], '');
  b.run(['export', '--help'], '');
  b.run(['gate', '--project', 'project'], '');
  b.run(['preflight', '--brief'], 'process.exitCode = 1;');      // the reader of the log; its answer is no news
  assert.equal(b.lines().length, 1);
  const { cmd, kind, exit, secs } = b.lines()[0];
  assert.deepEqual({ cmd, kind, exit }, { cmd: 'export', kind: 'ok', exit: 0 });
  assert.equal(typeof secs, 'number');
});

test('no project name, path, number, caption or other text of the user is in the log', () => {
  const b = box({ name: 'Purple Walrus' }), own = path.join(b.home, 'Marble Kettle');
  const file = (name, text) => { fs.writeFileSync(path.join(own, name), text); return path.join(own, name); };
  fs.mkdirSync(own);
  const at = ['--root', b.drafts, '--project', 'Purple Walrus'], text = 'lunch with the pelican at eleven';
  assert.equal(b.cli('snapshot', ...at, '--label', 'pelican-lunch').status, 0);
  const calls = [
    ['doctor', '--root', b.drafts, '--project', 'Velvet Cactus'],
    ['doctor', '--root', b.drafts, '--project=Velvet Cactus'],
    ['captions', ...at, '--text', text],                                  // the text in an argument
    ['Purple Walrus'], ['walrus'],                                       // a name where a command belongs
    ['restore', ...at, '--snapshot', text],                               // answers with the names of other snapshots, without quotes
    ['apply', ...at, '--spec', file('broken.json', `{"version": 1, "name": "${text}" "x"`)],      // the parser quotes the file
    ['apply', ...at, '--spec', file('text.json', JSON.stringify({ version: 1, name: 'x', operations: [{ op: text }] })), '--force-running'],
    ['apply', ...at, '--spec', path.join(own, 'pelican.json')],
    ['init-spec', '--output', path.join(own, 'none', 'pelican.json')],
    ['volume', ...at, '--at', text, '--level', '1'],
    ['notes', ...at, '--reject', text],
    ['stage', 'commit', ...at],
    ['oracle', 'diff', '--before', path.join(b.home, 'take.mp4'), '--after', own],
    ['doctor', '--root', b.drafts, '--project', '1224'],                   // CapCut names a project by its date
    ['captions', ...at, '--cues', file('cues.json', JSON.stringify([{ id: 1, text: '4821', start: 2, end: 1 }])), '--force-running'],
    ['apply', ...at, '--spec', file('lines.json', 'pin,4821\nx')],         // the parser quotes two lines of the file
    ['fade', ...at, '--segments', '73914 with the 86420, call 38465', '--in', '1'],      // answers with one part of the list
  ];
  for (const args of calls) assert.notEqual(b.cli(...args).status, 0, args.join(' '));
  assert.equal(b.lines().length, calls.length);
  // An error as it can come from anywhere, with the name bare, in quotes and in a path.
  b.run(['gate', '--project', 'Purple Walrus'], `failed(Object.assign(new Error(
    'Purple Walrus: "Marble Kettle" said lunch with the pelican, see ~/Marble Kettle/film.mp4 and “Velvet”'), { name: 'CapcutError', code: 'X' })); process.exitCode = 1;`);
  // A name can also be made of words that the tool uses itself. Then only the whole of it gives it away: as it was
  // typed, as the end of a path, as one part of a list, in quotes over two lines, in a path with spaces, in a long text.
  b.cli('doctor', '--root', b.drafts, '--project', 'CapCut project');
  b.cli('CapCut project');
  const long = 'reading a function '.repeat(200).trim();
  for (const [args, message] of [
    [['--src', '/x/to a function', '--segments', 'reading,is not defined'], 'to a function: is not defined'],
    [[], 'see "reading function", "not\ndefined" and ~/to a function/not defined.mov'],
    [['--text', long], `said ${long}`],
  ]) b.run(['gate', ...args], `failed(Object.assign(new Error(${JSON.stringify(message)}), { name: 'CapcutError', code: 'X' })); process.exitCode = 1;`);
  assert.deepEqual(b.lines().slice(-5).map(line => line.msg), ['… not found: …', 'Unknown command: …. Did you mean: …? Run `capcutctl help`.', '…', '…', '…']);
  b.run(['export', '--project', 'other'], `const { withExportTurn } = await import(${JSON.stringify(new URL('../src/export-guard.mjs', import.meta.url).href)});
    await withExportTurn('turn', () => withExportTurn('other', () => {}, { waitSeconds: 0 })).catch(error => { failed(error); process.exitCode = 2; });`);
  assert.match(b.lines().at(-1).msg, /^… is exporting \(pid …\)\. Run again later/, 'the name of the project that exports now, and of none in this call');
  const marker = b.run(['gate', '--project', 'Purple Walrus'], `import fs from 'node:fs';
    console.log(fs.readFileSync(process.env.CAPCUTCTL_STATE_DIR + '/run-' + process.pid + '.json', 'utf8'));`).stdout;
  const all = fs.readFileSync(b.log, 'utf8') + marker;
  assert.match(marker, /"cmd":"gate","project":"[0-9a-f]{8}"/);
  for (const word of ['purple', 'walrus', 'velvet', 'cactus', 'marble', 'kettle', 'lunch', 'pelican', 'eleven', 'film', path.basename(b.home)]) {
    assert.ok(!new RegExp(`(?<![a-z-])${word}(?![a-z])`, 'i').test(all), `"${word}" is in the log:\n${all}`);
  }
  assert.doesNotMatch(b.lines().map(({ msg, fix }) => `${msg} ${fix}`).join('\n'), /(?<![\p{L}\p{N}_-])\d/u, 'no number: it can be a date, a price or a PIN');
  // The same project gives the same mark by name and by path, and another project gives another one.
  const marks = b.lines().map(line => line.project);
  b.cli('stage', 'commit', '--project', b.project);
  assert.equal(b.lines().at(-1).project, marks[2]);
  assert.notEqual(marks[0], marks[2]);
  assert.equal(marks[0], marks[1]);
});

test('the log never breaks a command: a folder that cannot be written, a file in its place, a full disk, no working folder', () => {
  const good = ['contract', '--project', 'x'], bad = ['split', '--project', 'x', '--segment', 'A'];
  const full = `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs';
    for (const name of ['appendFileSync', 'writeFileSync', 'mkdirSync', 'unlinkSync']) {
      fs[name] = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
    }`)}`;
  const answers = (b, ...node) => [good, bad].map(args => (({ status, stdout, stderr }) => ({ status, stdout, stderr }))(
    spawnSync(process.execPath, [...node, CLI, ...args], { env: b.env, encoding: 'utf8' })));
  const healthy = box(), expected = answers(healthy);
  assert.equal(healthy.lines().length, 1, 'with a healthy folder the bad run is logged');
  assert.deepEqual(expected.map(answer => answer.status), [0, 2]);
  const readOnly = box(); fs.chmodSync(readOnly.state, 0o555);
  try { assert.deepEqual(answers(readOnly), expected); } finally { fs.chmodSync(readOnly.state, 0o755); }
  const isFile = box(); fs.rmdirSync(isFile.state); fs.writeFileSync(isFile.state, '');
  assert.deepEqual(answers(isFile), expected);
  const logIsFolder = box(); fs.mkdirSync(logIsFolder.log);
  assert.deepEqual(answers(logIsFolder), expected);
  assert.deepEqual(answers(box(), '--import', full), expected);
  const nowhere = box();
  assert.deepEqual(answers(nowhere, '--input-type=module', '-e', `import fs from 'node:fs';
    const folder = fs.mkdtempSync(process.env.HOME + '/gone-');
    process.chdir(folder);
    fs.rmdirSync(folder);
    await import(${JSON.stringify(pathToFileURL(CLI).href)});`), expected);
  assert.equal(nowhere.lines().length, 1, 'and the bad run is logged');
});

test('commands that end at the same time each keep their line', async () => {
  const b = box();
  await b.atOnce(12, 'split', '--segment', 'A');
  assert.equal(b.lines().length, 12);
  assert.ok(b.lines().every(line => line.code === 'UNKNOWN_OPTION'));
});

test('the log stays at about 1 MB: the oldest half goes, and commands at the same time lose no line', async () => {
  const b = box(), older = path.join(b.state, 'log.1.jsonl');
  const fill = cmd => b.write(...Array.from({ length: 5300 }, (_, i) => ({ at: ago(30), cmd, kind: 'usage', msg: `line ${i} ${'x'.repeat(30)}` })));
  fill('first');
  assert.ok(fs.statSync(b.log).size > 512 * 1024);
  await b.atOnce(8, 'split', '--segment', 'A');
  assert.equal(b.lines(older).filter(line => line.cmd === 'first').length, 5300, 'the full half is put aside whole');
  assert.equal([...b.lines(older), ...b.lines()].filter(line => line.cmd === 'split').length, 8);
  fill('second');
  b.cli('split', '--segment', 'A');
  assert.equal(b.lines(older).some(line => line.cmd === 'first'), false, 'the oldest half is gone');
  assert.equal(b.lines(older).filter(line => line.cmd === 'second').length, 5300);
  assert.ok(fs.statSync(older).size + fs.statSync(b.log).size < 1.2 * 1024 * 1024);
  assert.equal(b.lines().at(-1).code, 'UNKNOWN_OPTION');
  // The worst case, made to happen: both see the full file, and the slow one acts after the quick one is done.
  fill('third');
  const slowly = ms => `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs';
    const stat = fs.statSync, wait = new Int32Array(new SharedArrayBuffer(4));
    fs.statSync = (...args) => { const file = stat(...args); if (file?.size > 512 * 1024) Atomics.wait(wait, 0, 0, ${ms}); return file; };`)}`;
  await Promise.all([200, 900].map(ms => new Promise(done => {
    spawn(process.execPath, ['--import', slowly(ms), CLI, 'split', '--segment', 'A'], { env: b.env, stdio: 'ignore' }).on('exit', done);
  })));
  assert.equal(b.lines(older).filter(line => line.cmd === 'third').length, 5300);
});

test('the last 7 days: repeated failures first, with their fix, and how the exports went', async () => {
  const b = box(), at = ago(1), line = (cmd, kind, rest = {}) => ({ at, cmd, kind, exit: 1, secs: 1, ...rest });
  fs.writeFileSync(b.log, 'not a line\n{"at":"2026-\n[]\nnull\n{"kind":"crash"}\n');       // broken lines are passed over
  b.write(
    line('export', 'ok', { exit: 0, secs: 80 }), line('export', 'ok', { exit: 0, secs: 100 }), line('export', 'verdict', { secs: 300 }),
    line('export', 'refused', { code: 'EXPORT_MEDIA_PANEL', msg: 'Run `capcutctl localize --project NAME`.', fix: 'capcutctl localize --project NAME' }),
    line('export', 'killed'), line('export', 'usage', { msg: 'export requires --out FILE.mp4' }),
    line('split', 'usage', { code: 'UNKNOWN_OPTION', msg: 'Unknown … option: --segment.' }), line('punch', 'usage', { code: 'UNKNOWN_OPTION', msg: 'Unknown … option: --segment.' }),
    line('split', 'usage', { code: 'UNKNOWN_OPTION', msg: 'Unknown … option: --segment.' }),
    line('gate', 'verdict'), line('gate', 'verdict'),
    { ...line('export', 'ok', { secs: 1 }), at: ago(8) }, { ...line('split', 'refused', { code: 'OLD' }), at: ago(8) });
  const { exports, failures, saidNo, action, text } = await b.health();
  assert.deepEqual(exports, { tries: 5, good: 3, medianSeconds: 100 }, 'a wrong call is no try; a file that the gate refused is a good export');
  assert.deepEqual(failures.map(group => [group.code, group.count, group.commands]), [
    ['UNKNOWN_OPTION', 3, ['split', 'punch']], ['EXPORT_MEDIA_PANEL', 1, ['export']], [null, 1, ['export']], [null, 1, ['export']]]);
  assert.deepEqual(saidNo, { export: 1, gate: 2 });
  assert.deepEqual(action, []);
  assert.match(text(), /exports: 3 of 5 good, median 100 s\n {2}3x UNKNOWN_OPTION \(usage\) in split, punch: Unknown/);
  assert.match(text(), /EXPORT_MEDIA_PANEL.*\n +fix: capcutctl localize --project NAME\n/);
  assert.match(text(), /answered no or FAIL: export 1x, gate 2x\n\nNothing needs action\.$/);
  assert.match((await box().health()).text(), /exports: none\n {2}failures: none\n\nNothing needs action\.$/);
  const cut = box();
  fs.writeFileSync(cut.log, '{"at":"2026-');      // the disk was full in the middle of a line
  cut.cli('split', '--segment', 'A');
  assert.deepEqual((await cut.health()).failures.map(({ code }) => code), ['UNKNOWN_OPTION'], 'the line after a broken one can be read');
});

test('what needs action: the lock of a dead export, an old staged copy, little disk, a crash', async () => {
  const b = box(), folder = live => stageDirFor(live, path.join(b.state, 'stage')), stage = (live, startedAt, touched) => {
    const dir = folder(live);
    fs.mkdirSync(path.join(dir, '.capcutctl'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.capcutctl', 'stage-of.json'), JSON.stringify({ version: 1, live, startedAt }));
    if (fs.existsSync(live)) {
      fs.mkdirSync(path.join(live, '.capcutctl'), { recursive: true });
      fs.writeFileSync(path.join(live, '.capcutctl', 'stage.json'), JSON.stringify({ version: 1, stage: dir, startedAt }));
    }
    fs.writeFileSync(path.join(dir, 'draft_info.json'), '{}');
    fs.utimesSync(path.join(dir, 'draft_info.json'), new Date(touched), new Date(touched));
  };
  const what = async options => (await b.health(options)).action.map(item => `${item.what} ${item.fix}`);
  const lock = started => fs.writeFileSync(path.join(b.state, 'export.lock'), JSON.stringify({ pid: 4242, started, project: 'Demo' }));
  lock('mon');
  assert.deepEqual(await what({ started: () => 'mon' }), [], 'a live export is fine');
  for (const started of [() => null, () => 'tue']) {      // gone, or its number belongs to another program
    assert.deepEqual(await what({ started }), ['An export of "Demo" died and left its lock. capcutctl close']);
  }
  assert.deepEqual(await what({ started: () => { throw new Error('ps does not start in a sandbox'); } }), [], 'nobody knows');
  fs.rmSync(path.join(b.state, 'export.lock'));

  stage(b.project, ago(1), ago(90));               // a fresh copy keeps the old dates of its files
  fs.mkdirSync(path.join(b.state, 'stage', 'no-note'));
  assert.deepEqual(await what(), []);
  stage(b.project, ago(20), ago(2));               // an old one in use
  assert.deepEqual(await what(), []);
  stage(b.project, ago(20), ago(4.5));
  stage(path.join(b.drafts, 'gone'), ago(9.5), ago(30));
  assert.deepEqual((await what()).sort(), [
    `Nobody has touched the staged copy of "gone" for 9 days, and no project belongs to it. Only ${folder(path.join(b.drafts, 'gone'))} has its edits. `
      + 'If you renamed the project, give it that name back and the stage works again.',
    `Nobody has touched the staged copy of "project" for 4 days. capcutctl stage commit --project ${b.project}`]);
  // The project has a newer copy in another folder (CAPCUTCTL_STAGE_DIR): `stage commit` would write that one.
  const newer = path.join(b.home, 'stages', 'copy'), startedAt = ago(5);
  fs.cpSync(folder(b.project), newer, { recursive: true });
  fs.writeFileSync(path.join(newer, '.capcutctl', 'stage-of.json'), JSON.stringify({ version: 1, live: b.project, startedAt }));
  fs.writeFileSync(path.join(b.project, '.capcutctl', 'stage.json'), JSON.stringify({ version: 1, stage: newer, startedAt }));
  assert.doesNotMatch((await what()).join('\n'), /stage commit/);
  fs.rmSync(path.join(b.state, 'stage'), { recursive: true });

  assert.deepEqual(await what({ statfs: () => ({ bavail: 9.94e6, bsize: 1000 }) }), ['Only 9.9 GB of disk space is free. make room; an export stops below 5 GB']);
  assert.deepEqual(await what({ statfs: () => { throw new Error('EIO'); } }), []);

  b.write({ at: ago(1), cmd: 'cut', kind: 'refused', code: 'X' }, { at: ago(1), cmd: 'add', kind: 'crash', msg: 'null is not iterable', where: 'add.mjs:12' });
  assert.deepEqual(await what(), ['capcutctl add crashed: null is not iterable repair the tool at src/add.mjs:12']);
});

test('the staged copy of a renamed project: the advice brings its edits back, and nothing says to delete them', async () => {
  const b = box({ name: 'Demo' }), at = name => ['--root', b.drafts, '--project', name], renamed = path.join(b.drafts, 'Other');
  const later = async () => (await b.health({ now: Date.now() + 5 * DAY })).action.map(({ what, fix }) => `${what} ${fix}`);
  assert.equal(b.cli('stage', 'start', ...at('Demo')).status, 0);
  assert.equal(b.cli('split', ...at('Demo'), '--at', '1').status, 0, 'an edit that is only in the copy');
  assert.deepEqual(await later(), [`Nobody has touched the staged copy of "Demo" for 5 days. capcutctl stage commit --project ${b.project}`]);

  fs.renameSync(b.project, renamed);
  const wayBack = /If you renamed .*? works again\./.exec(b.cli('inspect', ...at('Other')).stderr)[0], told = await later();
  assert.equal(told.length, 1);
  assert.ok(told[0].includes(wayBack), told[0]);
  assert.doesNotMatch(told[0], /delete|discard|capcutctl stage/);
  writeCliProject(b.drafts, path.join(b.home, 'take.mp4'), { name: 'Demo' });
  assert.deepEqual(await later(), told, 'a new project with the old name has no part in it');
  // The new project is staged too, so the first copy is put aside. The advice is about the new one, and only that.
  const [, from, to] = /mv (\S+) (\S+)$/m.exec(b.cli('stage', 'start', ...at('Demo')).stderr);
  fs.renameSync(from, to);
  assert.equal(b.cli('stage', 'start', ...at('Demo')).status, 0);
  assert.deepEqual(await later(), [`Nobody has touched the staged copy of "Demo" for 5 days. capcutctl stage commit --project ${b.project}`]);
  assert.equal(b.cli('stage', 'discard', ...at('Demo')).status, 0);
  fs.rmSync(b.project, { recursive: true });
  fs.renameSync(to, from);

  fs.renameSync(renamed, b.project);
  assert.equal(b.cli('stage', 'commit', ...at('Demo'), '--force-running').status, 0);
  const draft = JSON.parse(fs.readFileSync(path.join(b.project, 'draft_info.json'), 'utf8'));
  assert.equal(draft.tracks.find(track => track.name === 'content').segments.length, 3, 'the edit is in the project');
});

test('--brief: no line when nothing needs action, else at most 5; a crash one time, the rest until it is done', async () => {
  const b = box(), crash = n => ({ at: ago(3 + n / 24), cmd: 'add', kind: 'crash', msg: 'x is not iterable', where: `add.mjs:${n}` });      // 1 is the newest
  b.write({ at: ago(1), cmd: 'split', kind: 'usage', code: 'UNKNOWN_OPTION' }, { at: ago(1), cmd: 'gate', kind: 'verdict' });
  const quiet = await b.health({ started: () => null });
  assert.deepEqual(quiet.brief([{ name: 'OCR tooling', ok: false, blocking: false, detail: 'x' }]), [], 'failures that need no action, and an optional tool');
  assert.equal(b.lines().length, 2, 'a silent look writes nothing');
  const machine = [{ name: 'ffmpeg', ok: false, detail: 'not on PATH', fix: 'brew install ffmpeg' }], ffmpeg = 'ffmpeg: not on PATH. Fix: brew install ffmpeg';
  assert.deepEqual(quiet.brief(machine), [ffmpeg]);

  b.write(crash(1), crash(1), crash(2));
  fs.writeFileSync(path.join(b.state, 'export.lock'), JSON.stringify({ pid: 4242, started: 'mon', project: 'Demo' }));
  const lock = 'An export of "Demo" died and left its lock. Fix: capcutctl close';
  assert.match(quiet.text(), /Needs action\n[^]*crashed 2 times/, 'a full preflight shows the crash and leaves it unseen');
  assert.deepEqual(quiet.brief(), ['capcutctl add crashed 2 times: x is not iterable Fix: repair the tool at src/add.mjs:1',
    'capcutctl add crashed: x is not iterable Fix: repair the tool at src/add.mjs:2', lock]);
  assert.deepEqual(quiet.brief(), [lock]);
  b.write(...[3, 4, 5, 6].map(crash));      // they began before the last look and ended after it
  assert.deepEqual(quiet.brief(machine), [...[3, 4, 5, 6].map(n => `capcutctl add crashed: x is not iterable Fix: repair the tool at src/add.mjs:${n}`),
    'and 2 more: capcutctl preflight'], 'what it says only one time comes first');
  assert.deepEqual(quiet.brief(machine), [lock, ffmpeg], 'never the same five lines each day');

  b.write(...[7, 8, 9, 10, 11, 12].map(crash));      // more places than it has lines: the full report has the rest, and so has the next brief
  const places = text => [...text.matchAll(/src\/add\.mjs:(\d+)/g)].map(([, line]) => Number(line));
  const [first, open, second] = [quiet.brief().join('\n'), quiet.text(), quiet.brief().join('\n')];
  assert.match(first, /\nand 3 more: capcutctl preflight$/);
  assert.deepEqual([first, open, second].map(places), [[7, 8, 9, 10], [11, 12], [11, 12]]);
  assert.deepEqual(quiet.brief(), [lock]);
  b.write(crash(7));
  assert.deepEqual(places(quiet.brief().join()), [7], 'it crashed again after it was shown');
});

test('capcutctl preflight shows the section, and --brief is silent or ends with 1', () => {
  const b = box(), run = (...args) => b.cli('preflight', '--root', b.drafts, ...args);
  const report = JSON.parse(run('--json').stdout);
  assert.deepEqual(report.health.exports, { tries: 0, good: 0, medianSeconds: null });
  // What this machine lacks (a CI runner has no Whisper) speaks as well: count it, so that the test holds anywhere.
  const open = report.checks.filter(check => !check.ok && check.blocking !== false).length + report.health.action.length;
  const before = run('--brief');
  assert.deepEqual([before.status, before.stdout === ''], open ? [1, false] : [0, true], before.stdout);
  b.write({ at: ago(1), cmd: 'add', kind: 'crash', msg: 'x is not iterable', where: 'add.mjs:1' });
  const text = run().stdout;
  assert.match(text, /The last 7 days\n {2}exports: none\n {2}1x crash in add: x is not iterable\n/);
  assert.equal(run().status, report.ok ? 0 : 1, 'a crash does not change the answer about the machine');
  const after = run('--brief');
  assert.equal(after.status, 1);
  assert.equal(after.stdout.trim().split('\n').length, Math.min(5, open + 1));
  assert.match(after.stdout, /^capcutctl add crashed: x is not iterable Fix: repair the tool at src\/add\.mjs:1\n/);
  assert.equal(run('--brief').stdout, before.stdout, 'a crash is said one time');
});

test('close takes the lock of a dead export away, and never the lock of one that lives', async t => {
  const b = box(), bin = path.join(b.home, 'bin'), trace = path.join(b.home, 'trace');
  const [lock, opened] = ['export.lock', 'opened-capcut.json'].map(name => path.join(b.state, name));
  const { processStart } = await import('../src/export-guard.mjs');
  // Only these programs are on the PATH, so the real CapCut is out of reach. The CapCut of a living export is a
  // program that sleeps, and it runs only when the note of the export about it is there.
  const program = (name, text) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const capcut = spawn('sleep', ['60']);
  t.after(() => capcut.kill());
  fs.mkdirSync(bin);
  program('pgrep', `[ -f '${opened}' ] && echo ${capcut.pid}`);
  program('osascript', `echo asked >> '${trace}'; exit 1`);
  program('ps', `exec ${['/bin/ps', '/usr/bin/ps'].find(file => fs.existsSync(file))} "$@"`);
  let why;      // what `close` says about a lock that stays
  const close = (more = {}) => {
    const env = { ...b.env, PATH: bin, ...more };
    delete env.CAPCUTCTL_ASSUME_RUNNING;
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'close'], { env, encoding: 'utf8' });
    why = stdout && JSON.parse(stdout).lock;
    return [status, stderr.split(':')[0], fs.existsSync(lock)];
  };
  const locked = (pid, started) => JSON.stringify({ pid, started, project: 'Demo' }), dead = spawnSync('true').pid;
  const itsCapcut = started => JSON.stringify({ pid: capcut.pid, started, by: process.pid });      // the export that lives opened it
  const busy = [3, 'EXPORT_BUSY', true], closed = [0, '', false];

  fs.writeFileSync(lock, locked(dead, 'Mon Jan  1 00:00:00 2024'));
  fs.chmodSync(b.state, 0o555);
  try { assert.deepEqual(close(), [0, '', true], 'a lock that it cannot remove is no reason not to close'); } finally { fs.chmodSync(b.state, 0o755); }
  assert.match(why, /EACCES|permission/i, 'and it says why the lock stays');
  assert.deepEqual([close(), why], [closed, undefined]);
  fs.writeFileSync(lock, locked(process.pid, processStart(process.pid)));
  fs.writeFileSync(opened, itsCapcut(processStart(capcut.pid)));
  for (const TZ of ['Asia/Tokyo', 'America/New_York']) assert.deepEqual(close({ TZ }), busy, `a shell in the time zone ${TZ}`);
  fs.rmSync(path.join(bin, 'ps'));
  assert.deepEqual(close(), [2, 'PROCESS_LIST_REFUSED', true], 'a sandbox starts no `ps`: that does not mean that the export died');

  // An export begins at the worst moment: `close` has read the dead lock, and asks if that program still lives.
  fs.writeFileSync(lock, locked(dead, 'long ago'));
  fs.writeFileSync(opened, itsCapcut('now'));
  program('ps', `echo "$4" >> '${trace}'\ncase "$4" in\n${dead}) echo '${locked(process.pid, 'now')}' > '${lock}'; exit 1;;\n*) echo now;;\nesac`);
  assert.deepEqual(close(), busy);

  for (const file of [lock, opened, trace]) fs.rmSync(file);
  assert.deepEqual(close(), closed);
  assert.equal(fs.existsSync(trace), false, 'it takes no turn of its own: that would stop another `close` at the same moment');
});

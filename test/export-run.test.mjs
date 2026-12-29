import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { hasBinary } from '../src/core.mjs';
import { processStart } from '../src/export-guard.mjs';
import { bridgeBinary } from '../src/native.mjs';
import { writeCliProject } from './helpers/cli-project.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// `capcutctl export` from its start to the finished file, on a pretended Mac. Each scenario has a home
// folder of its own, and every program through which an export reaches CapCut is a script below. PATH
// holds only them and /bin, so nothing here can touch the real CapCut. It runs on Linux too.
const all = tmpDir('capcutctl-export-run-'), stubs = path.join(all, 'stubs');
const CLI = fileURLToPath(new URL('../bin/capcutctl.mjs', import.meta.url));
const LEFT = 'capcutctl-unchecked-0123456789abcdef.mp4', HALF = '.capcutctl-01234567-89ab-cdef-0123-456789abcdef.mp4';
const MAC = `--import data:text/javascript,${encodeURIComponent('Object.defineProperty(process,"platform",{value:"darwin"})')}`;
const SCRIPTS = {
  capcut: 'n=0; while [ -d "$LAB" ] && [ $((n += 1)) -lt 600 ]; do sleep 0.2; done',       // it ends with its test, whatever happens
  // `building`: a build that saw no CapCut yet writes this note at the same moment.
  open: '[ -e "$LAB/building" ] && cp "$LAB/building" "$(cat "$LAB/note")"; echo "open $*" >> "$LAB/log"; capcut > /dev/null 2>&1 & echo $! > "$LAB/pid.new"; mv "$LAB/pid.new" "$LAB/pid"',
  // `opens-at` N: a CapCut that somebody opens just before the Nth look.
  pgrep: `n=$(cat "$LAB/opens-at" 2> /dev/null) && echo $((n - 1)) > "$LAB/opens-at" && [ "$n" -eq 1 ] && { capcut > /dev/null 2>&1 & echo $! > "$LAB/pid"; }
    kill -0 "$(cat "$LAB/pid" 2> /dev/null)" 2> /dev/null && cat "$LAB/pid" || exit 1`,
  osascript: 'echo quit >> "$LAB/log"; echo "User canceled" >&2; exit 1',      // CapCut's "finished" window refuses it like this
  caffeinate: `echo "caffeinate $*" >> "$LAB/log"
    case $1 in -u) echo '{"accessibility":true}' > "$LAB/mac.json";; *) while kill -0 "$4" 2> /dev/null; do sleep 0.2; done;; esac`,
  // The X-ray finds nothing, and writes no xray.json: the gate says no to that.
  python3: `case "$*" in *version_info*) echo '{"v":[3,13,0],"x":"python3"}';; *find_spec*) echo '[]';; *xray.py*) if [ -e "$LAB/xray.sh" ]; then . "$LAB/xray.sh"; else echo '{"out":"here","verdicts":[]}'; fi;; *) exit 1;; esac`,
  bridge: 'case $1 in check) cat "$LAB/mac.json";; look) echo "AXWindow [CapCut] 0,0 9x9";; export) echo "export $2 $3" >> "$LAB/log"; . "$LAB/export.sh";; esac',
};
const ANSWER = `printf '{"output":"%s","steps":{"home":7},"quiet":true}\\n' "$LAB/exports/$3.mp4"`;
const RENDER = `{ sleep 0.3; cp "$LAB/film.mp4" "$LAB/part"; mv "$LAB/part" "$LAB/exports/$3.mp4"; } > /dev/null 2>&1 & ${ANSWER}`;

const alive = pid => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const until = async (what, why) => { for (let i = 0; i < 600; i++) { if (what()) return; await new Promise(r => setTimeout(r, 25)); } assert.fail(why()); };
const files = dir => fs.readdirSync(dir).sort();

/** One Mac. `screen` is what the bridge says about it, `film` what CapCut writes, `render` what its export does, `more` its environment. */
function mac(t, { screen = {}, film = 'film', render = RENDER, more = {} } = {}) {
  const lab = fs.mkdtempSync(path.join(all, 'mac-')), at = (...names) => path.join(lab, ...names);
  const drafts = at('Movies', 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft'), state = at('state');
  for (const folder of ['exports', 'out', 'state/bin', 'tmp']) fs.mkdirSync(at(folder), { recursive: true });
  const project = writeCliProject(drafts, path.join(all, 'film.mp4'), { name: 'Take One' });
  fs.writeFileSync(path.join(drafts, 'root_meta_info.json'), JSON.stringify({ all_draft_store: ['Newer', 'Take One'].map((name, i) => (
    { draft_name: name, draft_fold_path: path.join(drafts, name), tm_draft_modified: 30 - i })) }));
  bridgeBinary({ dir: path.join(state, 'bin'), spawnCompiler: (command, args) => { fs.copyFileSync(path.join(stubs, 'bridge'), args.at(-1)); return { status: 0 }; } });
  fs.symlinkSync(path.join(all, `${film}.mp4`), at('film.mp4'));
  fs.writeFileSync(at('export.sh'), render);
  fs.writeFileSync(at('log'), '');
  // The stub, also in a checkout that has its own .venv.
  const env = { HOME: lab, LAB: lab, PATH: `${at('bin')}:${stubs}:/bin`, CAPCUTCTL_PYTHON: 'python3', CAPCUTCTL_STATE_DIR: state, XDG_CONFIG_HOME: at('none'), TMPDIR: at('tmp'), NODE_OPTIONS: MAC, ...more };
  const m = {
    at, project, folder: fs.realpathSync.native(project), out: at('out', 'final.mp4'), lock: at('state', 'export.lock'), owner: at('state', 'opened-capcut.json'),
    log: () => fs.readFileSync(at('log'), 'utf8').trim().split('\n').filter(Boolean),
    first: () => JSON.parse(fs.readFileSync(path.join(drafts, 'root_meta_info.json'), 'utf8')).all_draft_store.sort((a, b) => b.tm_draft_modified - a.tm_draft_modified)[0].draft_name,
    screen(state) { fs.writeFileSync(at('mac.new'), JSON.stringify({ accessibility: true, front: '', ...state })); fs.renameSync(at('mac.new'), at('mac.json')); },
    pid: () => fs.readFileSync(at('pid'), 'utf8').trim(),
    /** A CapCut that is open already: the user's, or (`left`) one of an export that was killed. */
    capcut({ left = false } = {}) {
      execFileSync(path.join(stubs, 'open'), [], { env });
      fs.writeFileSync(at('log'), '');
      if (left) fs.writeFileSync(m.owner, JSON.stringify({ pid: m.pid(), started: processStart(m.pid()), by: 1 }));
      return m.pid();
    },
    run(...args) {
      const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }), run = { child, out: '', err: '' };
      child.stdout.on('data', data => { run.out += data; });
      child.stderr.on('data', data => { run.err += data; });
      t.after(() => child.kill('SIGKILL'));
      run.done = once(child, 'close').then(([code, signal]) => Object.assign(run, { code: code ?? signal }));
      run.says = text => until(() => text.test(run.err), () => `it never said ${text}: ${run.err}`);
      return run;
    },
    export: (...args) => m.run('export', '--project', 'Take One', '--out', m.out, '--no-gate', ...args),
    /** A rulebook whose checks block the film, and one that says no but blocks nothing. It would tell of an older X-ray. */
    book(...runs) {
      const checks = [...runs.map((run, i) => ({ id: `check-${i}`, blocks: true, run })), { id: 'other', run: ['sh', '-c', 'cat "$LAB/out/final.xray/text.json" 2> /dev/null; exit 1'] }];
      fs.writeFileSync(at('book.json'), JSON.stringify({ checks: checks.map(check => ({ on: 'export', timeoutSeconds: 8, ...check })) }));
      return ['--rulebook', at('book.json')];
    },
  };
  m.screen(screen);
  return m;
}
/** What must be true after every export that ended, well or not: no CapCut of ours, no turn, no film that looks final, no captions. */
function nothingLeft(m, exports = []) {
  if (fs.existsSync(m.at('pid'))) assert.equal(alive(m.pid()), false, 'its CapCut is closed');
  assert.equal(fs.existsSync(m.lock), false, 'its turn is over');
  assert.deepEqual(files(m.at('exports')).filter(name => !exports.some(kept => kept.test(name))), []);
  assert.deepEqual([...files(m.at('out')).filter(name => name.startsWith('.')), ...files(m.at('tmp'))], []);
}

describe('capcutctl export, from start to end', { concurrency: 8, timeout: 50_000, skip: !(hasBinary('ffmpeg') && hasBinary('ffprobe')) && 'needs ffmpeg' }, () => {
  before(() => {
    fs.mkdirSync(stubs);
    for (const [name, body] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const name of ['ffmpeg', 'ffprobe']) fs.symlinkSync(process.env.PATH.split(path.delimiter).map(folder => path.join(folder, name)).find(file => fs.existsSync(file)), path.join(stubs, name));
    const film = (name, seconds) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x320:rate=30:duration=${seconds}`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(all, `${name}.mp4`)]);
    film('film', 3); film('short', 2);
    const hole = fs.readFileSync(path.join(all, 'film.mp4'));
    fs.writeFileSync(path.join(all, 'cut.mp4'), hole.subarray(0, -10));
    // Here the index comes last, as in CapCut's own films. FFmpeg writes its length as 0 until it is whole.
    const last = path.join(all, 'last.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(all, 'film.mp4'), '-c', 'copy', last]);
    const open = fs.readFileSync(last);
    open.writeUInt32BE(0, open.lastIndexOf('moov') - 4);
    fs.writeFileSync(path.join(all, 'open.mp4'), open.subarray(0, -10));
    fs.writeFileSync(path.join(all, 'hole.mp4'), hole.fill(0, Math.round(hole.length * 0.5), Math.round(hole.length * 0.7)));       // the length still reads as 3 s
  });

  it('opens CapCut behind the other apps, types a name that says unchecked, publishes the film and leaves nothing behind', async t => {
    const m = mac(t, { screen: { asleep: true } }), old = new Date(Date.now() - 2 * 86_400_000);
    for (const file of [m.at('exports', LEFT), m.at('out', HALF), m.at('exports', 'Take One.mp4')]) { fs.writeFileSync(file, ''); fs.utimesSync(file, old, old); }
    fs.writeFileSync(m.at('exports', LEFT.replace('0', 'f')), '');
    fs.writeFileSync(m.out, 'an older film');
    const { code, out, err } = await m.export('--overwrite').done;
    assert.equal(code, 0, err);
    const result = JSON.parse(out), log = m.log();
    assert.deepEqual([result.video, Math.round(result.duration), result.quiet, result.capcutClosed, result.timings.home], [m.out, 3, true, true, 7]);
    assert.ok(fs.readFileSync(m.out).equals(fs.readFileSync(path.join(all, 'film.mp4'))));
    assert.deepEqual([log[0], log[1]], ['caffeinate -u -t 2', 'open -g --env QT_MAC_DISABLE_FOREGROUND_APPLICATION_TRANSFORM=1 --env QT_MAC_SET_RAISE_PROCESS=0 -b com.lemon.lvoverseas']);
    assert.match(log.slice(2).sort().join('\n').replace(m.folder, 'FOLDER'), /^caffeinate -d -i -w \d+\nexport FOLDER capcutctl-unchecked-[0-9a-f]{16}$/);
    assert.equal(m.first(), 'Take One', 'first on Home');
    nothingLeft(m, [/^Take One\.mp4$/, /^capcutctl-unchecked-f/]);
    assert.equal(files(m.at('exports')).length, 2, 'only its own files of more than a day ago are cleaned up');
  });

  it('a film that the gate refuses has its name: exit 1, the answers of all checks, and how long they took', async t => {
    const m = mac(t);
    fs.mkdirSync(m.at('out', 'final.xray'));
    fs.writeFileSync(m.at('out', 'final.xray', 'text.json'), 'the text of an older film');
    const { code, out, err } = await m.run('export', '--project', 'Take One', '--out', m.out, ...m.book(['sh', '-c', 'echo x >> "$LAB/asked"'])).done;
    assert.equal(code, 1, err);
    const { gate, timings, xray } = JSON.parse(out), rules = gate.checks.filter(check => /rule:|xray:/.test(check));
    assert.deepEqual(rules.map(check => check.replace(/ (?:cannot read|\/).*/, '')), ['FAIL xray:', 'FAIL rule:other: exit 1: no output']);
    assert.deepEqual([xray.dir, fs.readFileSync(m.at('asked'), 'utf8')], ['here', 'x\n'], 'the check that can block a film is asked once');
    assert.ok(timings.gate > 0 && timings.total >= timings.gate + timings.checks, JSON.stringify(timings));
    nothingLeft(m);
  });

  it('an X-ray that fails says why, and what the other checks found by then is not lost', async t => {
    const m = mac(t);
    fs.writeFileSync(m.at('xray.sh'), 'echo "Traceback" >&2; echo "TRANSCRIBER_MISSING: install one" >&2; exit 1');
    const { code, err } = await m.run('export', '--project', 'Take One', '--out', m.out, ...m.book()).done;
    assert.equal(code, 2, err);
    assert.match(err, /^EXPORT_XRAY_FAILED: TRANSCRIBER_MISSING: install one/);
    assert.match(err, /failures: \[\{"id":"other","ok":false/);
    assert.ok(fs.existsSync(m.out));
    nothingLeft(m);
  });

  it('waits for a locked Mac without lighting it, closes what an interrupted export left only then, and exports the project as it is by then', async t => {
    const m = mac(t, { screen: { locked: true, asleep: true }, film: 'short' }), left = m.capcut({ left: true });
    const run = m.export();
    await run.says(/waiting: the Mac is locked/);
    assert.deepEqual([alive(left), m.log()], [true, []], 'nothing happens on a locked Mac');
    for (const name of fs.readdirSync(m.project, { recursive: true }).filter(name => /draft_info|template-2/.test(name))) {
      const file = path.join(m.project, name);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('3000000', '2000000'));      // its user makes it 1 s shorter
    }
    m.screen({});
    const { code, err, out } = await run.done;
    assert.equal(code, 0, err);
    assert.equal(Math.round(JSON.parse(out).duration), 2);
    assert.deepEqual([alive(left), m.log()[0], m.log()[1].slice(0, 7)], [false, 'quit', 'open -g'], 'a quit first, then the signal');
    nothingLeft(m);
  });

  it('never ends an open CapCut that somebody works in, and `capcutctl close` lets the waiting export go on', async t => {
    const m = mac(t, { screen: { front: 'com.lemon.lvoverseas' } }), left = m.capcut({ left: true });
    const run = m.export();
    await run.says(/waiting: CapCut is open.*`capcutctl close`/);
    m.screen({ front: 'com.apple.Safari' });
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual([alive(left), m.log()], [true, []]);
    const closed = await m.run('close').done;
    assert.equal(closed.code, 0, closed.err);
    assert.equal(alive(left), false);
    assert.equal((await run.done).code, 0, run.err);
    nothingLeft(m);
  });

  // 25 Dec 2026: the export ended its CapCut under the hands of its user, after a good film and after an error.
  // Here the bridge had the front too, for a click, and another app had it again before the bridge ended.
  it('leaves its CapCut open when somebody is in it at the end, says so, and the next export waits for them', async t => {
    const front = `echo FRONT >&2; echo BACK >&2; echo '{"accessibility":true,"front":"com.lemon.lvoverseas"}' > "$LAB/mac.json"`;
    const good = mac(t, { render: `${front}; ${RENDER}` }), bad = mac(t, { render: `${front}; echo "EXPORT_DIALOG_MISSING: no window" >&2; exit 2` });
    await Promise.all([[good, 0], [bad, 2]].map(async ([m, exit]) => {
      const { code, out, err } = await m.export().done, pid = m.pid();
      assert.equal(code, exit, err);
      assert.match(err, /^CapCut stays open, because you are in it\. The next export waits until you close it\.$/m);
      if (exit === 0) assert.deepEqual([JSON.parse(out).capcutClosed, JSON.parse(out).capcutLeftOpen], [false, 'somebody was in it when the export ended']);
      m.screen({ front: 'com.apple.Safari' });
      const next = await m.export('--overwrite', '--wait', '0').done;
      assert.deepEqual([next.code, next.err.slice(0, 20), alive(pid)], [3, 'EXPORT_CAPCUT_IN_USE', true]);
      assert.equal((await m.run('close').done).code, 0);
      nothingLeft(m);
    }));
  });

  it('exports the project whose folder it was given: a link and another letter case name the same one, a backup of it is refused', async t => {
    const m = mac(t), link = m.at('link'), backup = m.at('backup', 'Take One'), go = name => m.run('export', '--project', name, '--out', m.out, '--no-gate', '--overwrite').done;
    fs.symlinkSync(m.project, link);
    fs.cpSync(m.project, backup, { recursive: true });
    fs.copyFileSync(path.join(m.project, '..', 'root_meta_info.json'), m.at('backup', 'root_meta_info.json'));
    const names = [link, ...(fs.existsSync(m.project.toLowerCase()) ? ['take one'] : [])];          // a Mac's disk takes both
    for (const name of names) assert.equal((await go(name)).code, 0, name);
    const exports = () => m.log().filter(line => line.startsWith('export ')).map(line => line.split(' capcutctl-')[0]);
    assert.deepEqual(exports(), names.map(() => `export ${m.folder}`), 'the name on the card in CapCut');
    assert.equal(m.first(), 'Take One');
    const refused = await go(backup);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /^EXPORT_NOT_IN_CAPCUT: .*Give --project the name of a project that CapCut shows/);
    assert.equal(exports().length, names.length);
    nothingLeft(m);
  });

  it('never drives a CapCut that somebody opens a moment before it opens its own', async t => {
    const m = mac(t);
    fs.writeFileSync(m.at('opens-at'), '2');
    const run = m.export();
    await run.says(/waiting: CapCut is open/);
    assert.deepEqual(m.log(), []);
    process.kill(Number(m.pid()));                 // its user quits it
    assert.equal((await run.done).code, 0, run.err);
    assert.equal(m.log().filter(line => line.startsWith('export')).length, 1);
    nothingLeft(m);
  });

  for (const [code, why] of Object.entries({
    EXPORT_CAPCUT_IN_USE: { capcut: true }, EXPORT_SCREEN_RECORDED: { screen: { recorded: true } },
    EXPORT_SESSION_LOCKED: { screen: { locked: true, asleep: true } }, EXPORT_BUSY: { busy: true },
  })) {
    it(`${code} is "not now": exit 3, one message with what to do, and nothing is touched`, async t => {
      const m = mac(t, why), user = why.capcut && m.capcut();
      if (why.busy) fs.writeFileSync(m.lock, JSON.stringify({ pid: process.pid, started: processStart(process.pid), project: 'Other' }));
      const { code: exit, err } = await m.export('--wait', '0').done;
      assert.equal(exit, 3, err);
      assert.match(err, new RegExp(`^${code}: .*Run .*later`));
      assert.deepEqual([m.log(), files(m.at('out')), fs.existsSync(m.lock)], [[], [], Boolean(why.busy)]);
      if (user) assert.equal(alive(user), true);
    });
  }

  it('reads the project again after the wait: with a stage that began by then CapCut stays closed', async t => {
    const m = mac(t, { screen: { recorded: true } }), run = m.export();
    await run.says(/waiting: the screen is being recorded or shared/);
    const stage = await m.run('stage', 'start', '--project', 'Take One').done;
    assert.equal(stage.code, 0, stage.err);
    m.screen({});
    assert.equal((await run.done).code, 2);
    assert.match(run.err, /^STAGE_ACTIVE: .*`capcutctl stage commit --project NAME`/m);
    assert.deepEqual(m.log(), []);
    nothingLeft(m);
  });

  it('a build that began while CapCut was starting has the project: CapCut is closed again and nothing is exported', async t => {
    const m = mac(t), note = path.join(m.project, '.capcutctl', 'build-failed.json');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(m.at('note'), note);
    fs.writeFileSync(m.at('building'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, started: processStart(process.pid) }));
    const { code, err } = await m.export().done;
    assert.equal(code, 3, err);
    assert.match(err, /^EXPORT_BUILD_RUNNING: .*Run the same export when it has ended\.$/m);
    assert.deepEqual(m.log().filter(line => line.startsWith('export')), [], 'CapCut was not told to open it');
    nothingLeft(m);
  });

  it('starts again by itself when the Mac was locked before CapCut began to render', async t => {
    const m = mac(t, { render: `[ -e "$LAB/once" ] || { : > "$LAB/once"; echo "EXPORT_SESSION_LOCKED: the Mac was locked" >&2; exit 2; }; ${RENDER}` });
    const { code, err } = await m.export().done;
    assert.equal(code, 0, err);
    assert.deepEqual(m.log().filter(line => /^(open|export)/.test(line)).map(line => line.split(' ')[0]), ['open', 'export', 'open', 'export']);
    nothingLeft(m);
  });

  for (const [film, code, text] of [['hole', 'EXPORT_DAMAGED', /cannot be played to its end/], ['short', 'EXPORT_DURATION_MISMATCH', /it is 2s, the edit is 3s/]]) {
    it(`${code}: the older film stays, the bad one is kept under a name that says unchecked`, async t => {
      const m = mac(t, { film });
      fs.writeFileSync(m.out, 'an older film');
      const { code: exit, err } = await m.export('--overwrite').done;
      assert.equal(exit, 2, err);
      assert.match(err, new RegExp(`^${code}: `));
      assert.match(err, text);
      const kept = /kept at (\S+\/capcutctl-unchecked-[0-9a-f]{16}\.mp4)/.exec(err)?.[1];
      assert.ok(fs.existsSync(kept), err);
      assert.equal(fs.readFileSync(m.out, 'utf8'), 'an older film');
      nothingLeft(m, [/^capcutctl-unchecked-/]);
    });
  }

  // Found on GitHub, 25 Dec 2026: Ubuntu has the first one, and a film with a hole got its final name there.
  for (const [what, body, text] of [['that names the damage and ends with 0', 'echo "Error splitting the input into NAL units." >&2', /Error splitting the input into NAL units/],
    ['that is killed without a word', 'kill -9 $$', /ffmpeg ended with SIGKILL/]]) {
    it(`EXPORT_DAMAGED also with an ffmpeg ${what}`, async t => {
      const m = mac(t);
      fs.mkdirSync(m.at('bin'));
      fs.writeFileSync(m.at('bin', 'ffmpeg'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const { code, err } = await m.export().done;
      assert.deepEqual([code, fs.existsSync(m.out)], [2, false], err);
      assert.match(err, /^EXPORT_DAMAGED: /);
      assert.match(err, text);
    });
  }

  it('EXPORT_DAMAGED also names what a blocking check found', async t => {
    const m = mac(t, { film: 'hole' }), { code, err } = await m.export(...m.book(['sh', '-c', 'echo a private name >&2; exit 1'])).done;
    assert.equal(code, 2, err);
    assert.match(err, /^EXPORT_DAMAGED: [^]*failures: .*check-0.*a private name/);
  });

  it('a good film passes when ffmpeg is told to write a report and cannot, and when there is no folder for temporary files', async t => {
    const { code, err } = await mac(t, { more: { FFREPORT: `file=${path.join(all, 'none', 'report.log')}`, TMPDIR: path.join(all, 'none') } }).export().done;
    assert.equal(code, 0, err);
  });

  it('without --overwrite a film that is there already ends the export before it begins', async t => {
    const m = mac(t);
    fs.writeFileSync(m.out, 'an older film');
    const { code, err } = await m.export().done;
    assert.equal(code, 2);
    assert.match(err, /^EXPORT_EXISTS: .*--overwrite/);
    assert.deepEqual([m.log(), fs.readFileSync(m.out, 'utf8')], [[], 'an older film']);
  });

  it('a CapCut that ends in the middle of the rendering is known at once, and a file that appeared under the name stays', async t => {
    // ffprobe reads all of the length of `cut` and `open`, but their last bytes are not there.
    const crash = film => mac(t, { film, render: `cp "$LAB/film.mp4" "$LAB/exports/$3.mp4"; kill "$(cat "$LAB/pid")"; ${ANSWER}` });
    const crashed = ['cut', 'open'].map(crash), taken = mac(t, { render: `echo theirs > "$LAB/out/final.mp4"; ${RENDER}` });
    const [b, ...ended] = await Promise.all([taken, ...crashed].map(m => m.export().done));
    for (const [i, a] of ended.entries()) {
      assert.equal(a.code, 2);
      assert.match(a.err, /^EXPORT_APP_CLOSED: .*Export again\./);
      nothingLeft(crashed[i], [/^capcutctl-unchecked-/]);
    }
    assert.equal(b.code, 2);
    assert.match(b.err, /^EXPORT_PUBLISH_FAILED: .*--overwrite\. The film is kept at \S+\/capcutctl-unchecked-/);
    assert.equal(fs.readFileSync(taken.out, 'utf8'), 'theirs\n');
    nothingLeft(taken, [/^capcutctl-unchecked-/]);
  });

  it('a check that says no refuses the film with exit 6; one that cannot run is exit 2; one that reads its input does not hang', async t => {
    // The refusing check also takes CapCut's own file away, and the picture that is asked for cannot be made: it stays a "no".
    const reads = ['sh', '-c', 'cat; test "$CAPCUTCTL_EXPORT_NAME" = final.mp4'], broken = ['/no/such/check'], no = ['sh', '-c', 'rm "$LAB"/exports/capcutctl-unchecked-*; echo a private name >&2; exit 1'];
    const [refused, unknown, unread] = [mac(t), mac(t), mac(t)];
    fs.writeFileSync(unread.at('book.json'), '{ broken');
    const [a, b, c] = await Promise.all([refused.export('--grid', refused.at('film.mp4', 'grid.png'), ...refused.book(reads, broken, no)).done, unknown.export(...unknown.book(reads, broken)).done,
      unread.export('--rulebook', unread.at('book.json')).done]);
    assert.equal(a.code, 6, a.err);
    assert.match(a.err, /^EXPORT_BLOCKED: check-2: exit 1: a private name The file is kept as \S+final\.BLOCKED\.mp4/);
    assert.equal(b.code, 2, b.err);
    assert.match(b.err, /^EXPORT_CHECK_FAILED: check-1: could not run \/no\/such\/check: ENOENT .*Repair the check, then export again/);
    assert.equal(c.code, 2, c.err);
    assert.match(c.err, /^EXPORT_CHECK_FAILED: rulebook: /, 'a rulebook that cannot be read is not "no rulebook"');
    for (const m of [refused, unknown, unread]) { assert.deepEqual(files(m.at('out')), ['final.BLOCKED.mp4']); nothingLeft(m); }
  });

  it('a good film is not lost by a picture that cannot be made: it has its name, and the message says where', async t => {
    const m = mac(t), { code, err } = await m.export('--grid', m.at('film.mp4', 'grid.png')).done;
    assert.notEqual(code, 0);
    assert.ok(err.includes(`The film is exported: ${m.out}.`), err);
    assert.ok(fs.readFileSync(m.out).equals(fs.readFileSync(path.join(all, 'film.mp4'))));
    nothingLeft(m);
  });

  it('refuses an output folder that takes no file before CapCut opens', async t => {
    const m = mac(t), closed = m.at('closed');
    fs.mkdirSync(closed, { mode: 0o555 });
    for (const folder of [m.at('film.mp4', 'x'), ...(process.getuid() ? [closed] : [])]) {        // root writes everywhere
      const { code, err } = await m.run('export', '--project', 'Take One', '--out', path.join(folder, 'final.mp4')).done;
      assert.equal(code, 2, err);
      assert.match(err, /^EXPORT_OUT_FOLDER: .*Give --out another folder/);
    }
    assert.deepEqual(m.log(), []);
  });

  // 25 Dec 2026: a stopped export left its bridge clicking in CapCut, and "Take One.mp4" still appeared.
  it('a stopped export ends its bridge, its CapCut and its turn at once, and its unchecked film goes too', async t => {
    const working = mac(t, { render: 'echo $$ > "$LAB/bridge"; exec sleep 30' }), rendering = mac(t, { render: `echo half > "$LAB/exports/$3.mp4"; ${ANSWER}; : > "$LAB/bridge"` });
    const checking = mac(t), slow = checking.book(['sh', '-c', 'ls "$LAB/tmp" > "$LAB/bridge"; exec sleep 30']);
    const [a, b, c] = await Promise.all([[working, 'SIGTERM'], [rendering, 'SIGINT'], [checking, 'SIGINT', slow]].map(async ([m, signal, more = []]) => {
      const run = m.export(...more);
      await until(() => fs.existsSync(m.at('bridge')), () => `the bridge never started: ${run.err}`);
      await new Promise(r => setTimeout(r, 200));
      run.child.kill(signal);
      return run.done;
    }));
    assert.deepEqual([a.code, b.code, c.code], ['SIGTERM', 'SIGINT', 'SIGINT']);
    assert.equal(alive(fs.readFileSync(working.at('bridge'), 'utf8')), false, 'its bridge has ended');
    assert.match(fs.readFileSync(checking.at('bridge'), 'utf8'), /^capcutctl-rulebook-/, 'the captions were there');
    for (const m of [working, rendering, checking]) { nothingLeft(m); assert.deepEqual(files(m.at('out')), []); }
  });

  // Found in review, 25 Dec 2026: the bridge had CapCut in front for a click, and the stopped export took that for its user.
  it('an export that is stopped while it has CapCut in front closes it; the CapCut that its user is in stays open', async t => {
    const front = `echo '{"accessibility":true,"front":"com.lemon.lvoverseas"}' > "$LAB/mac.json"`, work = ': > "$LAB/bridge"; exec sleep 30';
    // `kept`: the app that had the front is gone, so nobody took it when the bridge ended.
    const [ours, crashed, kept, theirs] = [`${front}; echo FRONT >&2; ${work}`, `${front}; echo FRONT >&2; kill -9 $$`, `${front}; echo FRONT >&2; ${RENDER}`, `${front}; ${work}`].map(render => mac(t, { render }));
    const stopped = async m => {
      const run = m.export();
      await until(() => fs.existsSync(m.at('bridge')), () => `the bridge never started: ${run.err}`);
      await new Promise(r => setTimeout(r, 200));
      run.child.kill('SIGTERM');
      return run.done;
    };
    const [a, b, c, good] = await Promise.all([stopped(ours), crashed.export().done, stopped(theirs), kept.export().done]);
    assert.deepEqual([a.code, b.code, c.code, good.code], ['SIGTERM', 2, 'SIGTERM', 0]);
    assert.match(b.err, /^EXPORT_BRIDGE_FAILED: the bridge to CapCut failed: it ended with SIGKILL\. Export again\.$/m);
    for (const m of [ours, crashed, kept]) nothingLeft(m);
    assert.match(c.err, /^CapCut stays open, because you are in it\./m);
    assert.deepEqual([alive(theirs.pid()), fs.existsSync(theirs.lock)], [true, false]);
  });
});

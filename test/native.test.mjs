import './helpers/neutral-profile.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpDir } from './helpers/tmp.mjs';

// The bridge itself is Swift. Here a shell script stands in for it: what is tested is how it is run.
const dir = tmpDir('capcutctl-native-'), state = path.join(dir, 'state');
fs.mkdirSync(state);
process.env.CAPCUTCTL_STATE_DIR = state;
const { awakeNow, bridge, bridgeBinary, runAside } = await import('../src/native.mjs');
const { againAfterLock, waitForStagedExport } = await import('../src/export.mjs');
const { macReady, withExportTurn } = await import('../src/export-guard.mjs');
const { askChecks } = await import('../src/rulebook.mjs');

let count = 0;
const script = body => { const file = path.join(dir, `bridge-${++count}`); fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return file; };
const run = (body, options) => bridge(['export'], { binary: () => script(body), ...options });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async what => { for (let i = 0; i < 400; i++) { if (what()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
const video = { format: { duration: '3' }, streams: [{ codec_type: 'video' }] };

// The clock that Node reads goes on while the lid is closed. `sleep()` is an hour of that.
const real = performance.now.bind(performance);
let slept = 0;
const sleep = () => { slept += 3_600_000; };
performance.now = () => real() + slept;

test('an hour with the lid closed counts for nothing, in every limit of an export', async () => {
  const limit = 6, soon = () => setTimeout(sleep, 200), deadline = () => awakeNow() + limit * 1000;
  soon();
  assert.equal(await run('sleep 0.7; echo done', { timeoutMs: limit * 1000 }), 'done\n');
  soon();
  assert.equal((await askChecks([{ id: 'slow', timeoutSeconds: limit, run: ['sleep', '0.7'] }], { doc: {} })).get('slow').ok, true);
  let polls = 0;
  assert.equal(await waitForStagedExport('/x.mp4', 3, { timeoutMs: limit * 1000, intervalMs: 1, size: () => { if (++polls === 5) sleep(); return polls < 9 ? 0 : 7; },
    probe: () => video, look: () => assert.fail('it gave up') }), video);
  let looks = 0;
  await macReady({ deadline: deadline(), check: async () => ({ accessibility: true, locked: ++looks < 4 }), status: () => ({ running: false, pids: [] }),
    sleep: async () => { if (looks === 2) sleep(); }, note: () => {} });
  const lock = path.join(state, 'export.lock'), started = pid => String(pid);
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, started: '1', project: 'Busy' }));
  let turns = 0;
  await withExportTurn('Mine', async () => {}, { waitSeconds: limit, started, note: () => {}, sleep: async () => { sleep(); if (++turns === 2) fs.unlinkSync(lock); } });
  let tries = 0;
  assert.equal(await againAfterLock(async () => { sleep(); if (++tries < 3) throw Object.assign(new Error('x'), { code: 'EXPORT_SESSION_LOCKED' }); return 'video'; }, { deadline: awakeNow() + 6000 }), 'video');
});

test('the bridge gives its whole answer, and a failure keeps its code: 3 for "not now", 6 for "a person has to look", 2 for the rest', async () => {
  const text = `{"x":"${'جيميناي'.repeat(20000)}"}`, file = path.join(dir, 'long.json');       // longer than one piece of a pipe
  fs.writeFileSync(file, text);
  assert.equal(await run(`cat '${file}'`), text);
  await assert.rejects(run('echo "one: line" >&2; echo "EXPORT_SESSION_LOCKED: the lid closed" >&2; exit 2'), { code: 'EXPORT_SESSION_LOCKED', exitCode: 3, message: 'EXPORT_SESSION_LOCKED: the lid closed' });
  for (const [code, exitCode] of Object.entries({ EXPORT_POINT_OCCLUDED: 3, EXPORT_FOCUS_LOST: 3, EXPORT_NOT_OFFERED: 6, EXPORT_WINDOW_IN_WAY: 6, EXPORT_WRONG_PROJECT: 2 })) {
    await assert.rejects(run(`echo "${code}: said by the bridge" >&2; exit 2`), { code, exitCode, message: `${code}: said by the bridge` });
  }
  await assert.rejects(run('exit 9'), { code: 'EXPORT_BRIDGE_FAILED', exitCode: 2, message: /it ended with exit 9\. Export again\.$/ });
  await assert.rejects(bridge(['check'], { binary: () => '/no/such/bridge' }), { code: 'EXPORT_BRIDGE_FAILED', message: /ENOENT/ });
});

test('a bridge that hangs is stopped, also one that does not hear the first signal', { timeout: 20_000 }, async () => {
  await assert.rejects(run('exec sleep 60', { timeoutMs: 300 }), { code: 'EXPORT_BRIDGE_FAILED', message: /did not end within 0\.3 s/ });
  const { error, signal } = await runAside('sh', ['-c', 'trap "" TERM; sleep 60 & wait; sleep 60'], { timeoutMs: 300 });
  assert.deepEqual([error.code, signal], ['ETIMEDOUT', 'SIGKILL']);
  const loud = await runAside('yes', [], { timeoutMs: 15_000 });
  assert.deepEqual([loud.error.code, loud.stdout.length < 2 ** 27], ['ENOBUFS', true], 'one that prints without end too');
});

/** A program that waits for a bridge inside two `ending`s, as an export does. */
async function program(how) {
  const at = path.join(dir, `program-${++count}`), native = JSON.stringify(new URL('../src/native.mjs', import.meta.url).href);
  fs.mkdirSync(at);
  const file = script(`echo $$ > '${at}/pid'; exec sleep 60`), log = JSON.stringify(path.join(at, 'log'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs';
    const { bridge, ending } = await import(${native}), say = text => fs.appendFileSync(${log}, text + ' ');
    process.on('exit', () => say('exit'));
    if (${how === 'error'}) setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(at, 'pid'))})) throw new Error('boom'); }, 20);
    await ending(() => ending(() => bridge(['export'], { binary: () => ${JSON.stringify(file)} }), end => say('inner' + (end ? ':' + end : ''))), () => say('outer'));`],
  { stdio: 'ignore' }), closed = once(child, 'close');
  assert.ok(await until(() => fs.existsSync(path.join(at, 'pid')) && fs.readFileSync(path.join(at, 'pid'), 'utf8').trim()), 'the bridge started');
  const pid = Number(fs.readFileSync(path.join(at, 'pid'), 'utf8'));
  if (how !== 'error') child.kill(how);
  const [code, signal] = await closed;
  return { code, signal, log: fs.existsSync(path.join(at, 'log')) ? fs.readFileSync(path.join(at, 'log'), 'utf8').trim() : '', gone: await until(() => !alive(pid)) };
}

// 25 Dec 2026: a stopped export left its bridge clicking in CapCut, its lock and its CapCut behind.
test('Ctrl-C, SIGTERM or an error end the bridge too, and everything an export opened, newest first', async () => {
  const [stopped, interrupted, broken] = await Promise.all(['SIGTERM', 'SIGINT', 'error'].map(program));
  assert.deepEqual(stopped, { code: null, signal: 'SIGTERM', log: 'inner:SIGTERM outer', gone: true }, 'and the signal still ends the program, as the run log needs it');
  assert.deepEqual(interrupted, { code: null, signal: 'SIGINT', log: 'inner:SIGINT outer', gone: true });
  assert.deepEqual(broken, { code: 1, signal: null, log: 'exit inner outer', gone: true });
});

test('EXPORT_TIMEOUT names the windows that CapCut shows, and keeps the whole look for its owner', async () => {
  const looks = path.join(state, 'looks'), shown = 'AXWindow [CapCut] 0,33 1728x999\nAXStaticText [Take One] = /private/take.mp4 1,1 9x9\nAXSheet 504,201 720x663\nAXWindow [Link media] 1,1 9x9\n';
  bridgeBinary({ spawnCompiler: (command, args) => { fs.writeFileSync(args.at(-1), `#!/bin/sh\n[ "$1" = look ] && printf '%s' '${shown}'\n`, { mode: 0o755 }); return { status: 0 }; } });
  fs.mkdirSync(looks, { recursive: true });
  for (let i = 10; i < 35; i++) fs.writeFileSync(path.join(looks, `2026-01-${i}.txt`), '');
  let now = 0;
  await assert.rejects(waitForStagedExport('/stage/x.mp4', 3, { now: () => now, sleep: async ms => { now += ms; }, timeoutMs: 60_000, size: () => 5, probe: () => { throw new Error('not whole'); } }), error => {
    assert.equal(error.code, 'EXPORT_TIMEOUT');
    assert.match(error.message, /after 1 minutes \(not whole\)\. CapCut shows: CapCut, untitled window, Link media\. .*Export again\.$/);
    assert.doesNotMatch(error.message, /take\.mp4|Take One/);
    assert.equal(fs.readFileSync(error.details.screen, 'utf8'), shown);
    assert.equal(fs.statSync(error.details.screen).mode & 0o777, 0o600);
    return true;
  });
  const kept = fs.readdirSync(looks).sort();
  assert.deepEqual([kept.length, kept[0]], [20, '2026-01-16.txt'], 'the newest 20');
});

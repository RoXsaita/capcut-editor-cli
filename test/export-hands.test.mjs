import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers/tmp.mjs';

// The hands of the export (export.swift) are for a Mac: they do not compile anywhere else. Their eyes and the guard
// process need a real CapCut; everything they send, and to whom, is tested here.
const file = name => fileURLToPath(new URL(name, import.meta.url));
const binary = path.join(tmpDir('capcutctl-hands-'), 'hands');
let results = null;
function did(name) {
  if (!results) {
    const built = spawnSync('swiftc', ['-D', 'PRETEND', '-parse-as-library', ...['../src/native/flow.swift', '../src/native/export.swift', './helpers/pretend-mac.swift'].map(file), '-o', binary], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const ran = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
    results = new Map(ran.stdout.trim().split('\n').map(line => JSON.parse(line)).map(r => [r.name, r]));
  }
  assert.ok(results.has(name), `no scenario called "${name}"`);
  return results.get(name);
}
const MOVE = 'move at 350,220', DOWN = 'down at 350,220', UP = 'up at 350,220', BACK = 'pointer back to 900,500';
const behind = acts => acts.map(act => `CapCut: ${act}, window 7`), front = acts => acts.map(act => `screen: ${act}`);

if (process.platform === 'darwin') {
  test('behind the user\'s app every click names CapCut\'s process and the window it is for', () => {
    assert.deepEqual([did('behind: a click').said, did('behind: a click').acts], [true, behind([MOVE, DOWN, UP])]);
    const wheel = did('behind: the wheel');
    assert.equal(wheel.said, true);
    assert.ok(wheel.acts.length === 2 && wheel.acts.every(act => act.startsWith('CapCut: ')));
    assert.deepEqual(did('behind: the end').acts, [], 'nothing was taken, so nothing is given back');
  });

  // A click without a window goes to CapCut's main window: into the open project's timeline (25 Dec 2026).
  test('no click is sent to a window that has closed, or to a card that has moved', () => {
    for (const name of ['behind: the window closes before the press', 'behind: the card moves before the press']) {
      assert.deepEqual([did(name).said, did(name).acts], [false, behind([MOVE])], name);
    }
    assert.deepEqual(did('behind: the window closes under the press').acts, behind([MOVE, DOWN]));
  });

  // Found in review, 25 Dec 2026: the press came 0.15 s after the look at the front app, or, with a busy CapCut, seconds
  // after it, and could land in his.
  test('with CapCut in front, a user who goes back to his app gets no click there', () => {
    assert.deepEqual([did('in front: a click').said, did('in front: a click').acts], [true, [...front([MOVE, DOWN, UP]), BACK]]);
    for (const name of ['before the press', 'while CapCut names the window for the press'].map(when => `in front: he goes back to his app ${when}`).concat('in front: the wheel, and he goes back to his app')) {
      assert.deepEqual([did(name).said, did(name).acts], [false, [...front([MOVE]), BACK]], name);
    }
    assert.deepEqual(did('in front: he goes back to his app before the pointer moves').acts, [BACK]);
    assert.deepEqual(did('in front: the window closes under the press').acts, [...front([MOVE, DOWN, UP]), BACK], 'a button that went down comes up again');
  });

  test('the front is taken after one notice, never in a recording, and given back at the end', () => {
    const twice = did('in front: CapCut has to come forward, twice');
    assert.deepEqual(twice.acts.filter(act => !act.startsWith('screen: ')), ['says FRONT', 'notice', 'front: CapCut', BACK, 'front: CapCut']);
    assert.deepEqual([did('in front: he keeps the front').said, did('in front: he keeps the front').held], [false, "the user's app"]);
    const recorded = did('in front: somebody records the screen');
    assert.deepEqual([recorded.said, recorded.acts, recorded.held], [false, [], 'a recording of the screen']);
    assert.deepEqual(did('in front: the end, and his app does not come').acts.slice(-2), ["front: the user's app", 'guard'], 'it never says BACK: CapCut is in front because of us');
    const end = did('in front: the end, and macOS needs a moment');
    assert.deepEqual([end.said, end.acts.slice(-3)], [true, ["front: the user's app", 'says BACK', 'guard']], 'an app that has not come forward yet looks like a user in CapCut');
    assert.deepEqual(did('in front: the end, and he is in his app').acts.slice(-3), ['screen: key up 48 \t', 'says BACK', 'guard'], 'nobody pulls him out of it');
  });

  // The proof that the right project is open: CapCut writes these three files each time, and `capcutctl` never does.
  test('the stamp of a project changes when CapCut opens it, and only then', () => {
    assert.deepEqual(did('a folder, and what CapCut writes into it').acts, ['draft_info.json: the same stamp, and it stays',
      ...['draft.extra', 'draft.extra', 'timeline_layout.json', 'attachment_editing.json'].map(name => `${name}: another stamp, and it stays`)]);
  });

  test('a name is typed as text, sixteen letters at a time, without the keys that the user holds down', () => {
    const keys = did('behind: a name').acts;
    assert.ok(keys.every(act => act.startsWith('CapCut: key ')));
    assert.deepEqual(keys.filter(act => act.includes('down')).map(act => act.slice('CapCut: key down '.length)), ['command 0 a', '0 a name of 21 let', '0 ters.', '48 \t']);
  });

  test('the bridge ends by itself when the export that started it is gone, and gives the front back first', () => {
    did('behind: a click');
    const said = path.join(path.dirname(binary), 'orphan.txt');
    spawnSync('sh', ['-c', '"$0" orphan "$1" & sleep 1', binary, said], { stdio: 'ignore' });
    assert.equal(fs.readFileSync(said, 'utf8'), 'started\n');
    spawnSync('sleep', ['5']);
    assert.equal(fs.readFileSync(said, 'utf8'), "started\nfront: CapCut\nfront: the user's app\n", 'and it does not go on clicking for nobody');
  });
}

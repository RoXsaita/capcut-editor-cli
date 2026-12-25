import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const swiftc = spawnSync('swiftc', ['--version'], { encoding: 'utf8' }).status === 0;
const skip = !swiftc && 'swiftc not installed';

/** The export's own decisions (flow.swift) against a pretend CapCut, one result per scenario. */
let results = null;
function played(name) {
  if (!results) {
    const binary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-flow-')), 'pretend');
    const built = spawnSync('swiftc', ['-parse-as-library', file('../src/native/flow.swift'), file('./helpers/pretend-capcut.swift'), '-o', binary], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const ran = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
    results = new Map(ran.stdout.trim().split('\n').map(line => JSON.parse(line)).map(r => [r.name, r]));
  }
  const result = results.get(name);
  assert.ok(result, `no scenario called "${name}"`);
  return result;
}
/** One start, of the right project, to the file it reported. `fronts` = how often CapCut took the front. */
function exported(name, { within = Infinity, fronts = 0, project = 'Take One' } = {}) {
  const r = played(name);
  assert.equal(r.output, '/exports/stage-1.mp4', `${name}: ${r.code || ''} ${r.text || ''}`);
  assert.equal(r.started, 'stage-1', `${name}: CapCut writes another name than the one we check`);
  assert.deepEqual([...new Set(r.opened)], [project], `${name}: opened another project`);
  assert.equal(r.starts, 1, `${name}: started ${r.starts} times`);
  assert.equal(r.elsewhere, 0, `${name}: a key went to another app`);
  assert.equal(r.uploads, false, `${name}: rendered with the cloud copy on`);
  assert.equal(r.fronts, fronts, `${name}: CapCut took the front ${r.fronts} time(s)`);
  assert.ok(r.seconds <= within, `${name}: ${r.seconds} s, more than ${within}`);
  return r;
}
function refused(name, code, text) {
  const r = played(name);
  assert.equal(r.code, code, `${name}: ${r.output || r.text}`);
  assert.match(r.text, text);
  assert.equal(r.starts, 0);
  return r;
}

test('a CapCut that is ready is used at once: nothing sleeps for a fixed time', { skip }, () => {
  exported('ready at once', { within: 6.5 });     // of which 3.5 s are CapCut's own (Limits.settle)
});

// 13 Dec 2026: the bridge gave a cold CapCut 10 s, then said it had no project cards, so every
// export got a fixed 25 s sleep first. The sleep is gone; these are the starts it was hiding.
test('a cold start, a late card and a busy CapCut are waited for, however long they take', { skip }, () => {
  exported('cold start, cards after 14 s, titles after 16 s', { within: 25 });
  refused('the same cold start with the old limit of 10 s', 'EXPORT_HOME_UNAVAILABLE', /no project cards .* after 10 s/);
  exported('project copied a moment ago, listed after 38 s', { within: 50 });
  exported('CapCut too busy to answer while it starts', { within: 18 });
});

test('only the exact project is opened, wherever its card is and however Home moves', { skip }, () => {
  const far = exported('an old project far down Home', { within: 25 });
  assert.ok(far.scrolled > 0);
  for (const name of ['ready at once', 'the card comes a second after the others', 'the titles come three seconds after the cards',
    'Home stays for three seconds after the click']) assert.equal(exported(name, { within: 9 }).scrolled, 0, `${name}: nothing to scroll for`);
  refused('CapCut starts with another project open', 'EXPORT_HOME_UNAVAILABLE', /no project cards/);
  refused('a project Home never lists', 'EXPORT_PROJECT_NOT_ON_HOME', /no card titled "Take One"/);
  refused('no cards at all', 'EXPORT_HOME_UNAVAILABLE', /CapCut shows: CapCut/);
});

// 25 Dec 2026: a new project moves every card one place on, and the click that was on its way opened the
// neighbour. Only a move in the last moment can still do that, and then nothing is exported.
test('a card that moved is not clicked, and another project is never exported', { skip }, () => {
  const wrong = [];
  for (let ms = 900; ms <= 2100; ms += 25) {
    const name = `a new project appears on Home after ${ms} ms`;
    if (played(name).code) { refused(name, 'EXPORT_WRONG_PROJECT', /opened "Client Video", not "Take One"/); wrong.push(ms); } else exported(name, { within: 8 });
  }
  assert.ok(wrong.length <= 2, `the click opened the neighbour in ${wrong.length} of 49 moments: ${wrong.join(', ')} ms`);
  const other = refused('the click opens another project', 'EXPORT_WRONG_PROJECT', /opened "Client Video", not "Take One"; nothing was exported/);
  assert.equal(other.typed, '', 'and its name is left as it was');
});

// 25 Dec 2026, live: with Name.mp4 in Downloads CapCut offered "Name(1)", and it cut a name of 72 letters after 44.
// Both exports were refused. CapCut also writes into the folder of the project that it opens.
test('the folder says which project is open when the offered name does not', { skip }, () => {
  exported('a file with the project\'s name is there', { within: 6.5 });
  exported('a long name that CapCut cuts', { within: 6.5, project: 'A name with a colon: and more letters than CapCut offers' });
  exported('a project whose name ends in a number', { within: 6.5, project: 'Take One(1)' });
  refused('the click opens the neighbour, and CapCut offers our name for it', 'EXPORT_WRONG_PROJECT', /nothing was exported/);
  exported('a CapCut that writes nothing into the folder', { within: 6.5 });
  refused('a CapCut that writes nothing, and a file with the project\'s name', 'EXPORT_WRONG_PROJECT', /opened "Take One\(1\)", not "Take One"/);
});

test('a window over Home is waited for, then named', { skip }, () => {
  exported('a window lies over Home for 12 s', { within: 20 });
  refused('a window stays over Home', 'EXPORT_WINDOW_IN_WAY', /Link media.*project card.*answer that window/);
  exported('something small over the middle of the card', { within: 6.5 });
  exported('a window lies over the Export window for 3 s', { within: 10 });
  refused('a window stays over the Export window', 'EXPORT_WINDOW_IN_WAY', /What is new.*answer that window/);
});

// 25 Dec 2026: CapCut answers an early "Export" with an advert that no reader can read, and a project
// that is still loading does not answer at all. Neither is a reason to take the user's screen.
test('CapCut gets time to know the account and to load the project', { skip }, () => {
  assert.equal(exported('ready at once').adverts, 0, 'the first question comes late enough');
  const early = exported('asked too early, CapCut shows its advert', { within: 14 });
  assert.deepEqual([early.adverts, early.strayClicks], [1, 0], 'closed by its own "Back to edit"');
  const other = exported('the advert has another size, and nobody knows its buttons', { within: 16, fronts: 1 });
  assert.deepEqual([other.adverts, other.strayClicks], [1, 0], 'closed by Esc, in front, and never clicked');
  const moved = exported('the advert has its size and other buttons', { within: 12, fronts: 1 });
  assert.deepEqual([moved.adverts, moved.strayClicks], [1, 2], 'the place that we know is tried twice, not for a minute');
  const foreign = exported('a CapCut in another language shows its advert', { within: 32, fronts: 1 });
  assert.deepEqual([foreign.adverts, foreign.strayClicks], [1, 0], 'its button can be in another place, so this one is not clicked either');
  assert.equal(exported('CapCut knows the account only after 12 s', { within: 24 }).adverts, 3, 'asked again after a longer pause each time');
  assert.equal(refused('the advert comes back every time', 'EXPORT_NOT_OFFERED', /shows it again after it was closed 3 time\(s\).* no free export left/).adverts, 4);
  assert.ok(played('the advert comes back every time').seconds < 25);
  exported('a project on screen that hears no Export for 9 s', { within: 22 });
  exported('CapCut is busy for 16 s with the project, and misses the first Export', { within: 26 });
  exported('a CapCut in another language', { within: 25, fronts: 1 });
});

test('a click that did nothing is done again; an export that started never is', { skip }, () => {
  exported('the first click on the card is swallowed', { within: 14 });
  exported('the menu and the Export button are swallowed once', { within: 9 });
  exported('the start is swallowed twice', { within: 14, fronts: 1 });
  // A busy CapCut can show the window without its button for a moment. That is not a start.
  exported('two looks do not see the button, before our click', { within: 7 });
  for (let look = 1; look <= 8; look += 1) exported(`the start is missed, and look ${look} does not see the button`, { within: 10 });
});

// 25 Dec 2026: he works on this Mac while it exports. CapCut gets its clicks and keys behind his
// app; only a CapCut that hears none of them comes to the front.
test('the user keeps the screen; a CapCut that hears nothing in the background gets the front', { skip }, () => {
  exported('CapCut hears nothing in the background', { within: 18, fronts: 1 });
  exported('it hears nothing, and the user keeps taking the front', { within: 30, fronts: 2 });
  exported('it hears nothing, and another app\'s window lies over it for a while', { within: 34, fronts: 1 });
  refused('it hears nothing, and another app\'s window stays over it', 'EXPORT_POINT_OCCLUDED', /Google Chrome.*project card/);
  assert.equal(refused('it hears nothing, and the user stays in another app', 'EXPORT_FOCUS_LOST', /Mail kept the front/).elsewhere, 0);
});

// The first full-screen export (25 Dec 2026) waited until the user came back. Since then CapCut's main window is read on
// its own desktop. When that does not work either, CapCut comes forward.
test('CapCut on another desktop, where it cannot be read, comes to the front for the clicks, and not for a short look away', { skip }, () => {
  exported('CapCut is on another desktop and cannot be read there', { within: 13, fronts: 1 });
  exported('it goes there while the Export window is open', { within: 13, fronts: 1 });
  exported('the user looks at another desktop for two seconds', { within: 9 });
  refused('CapCut is on another desktop, and the user stays in another app', 'EXPORT_FOCUS_LOST', /Mail kept the front/);
});

test('our own file name is typed, the format is mp4 and the cloud copy is off before anything renders', { skip }, () => {
  assert.equal(exported('ready at once').typed, 'stage-1', 'an unchecked video never gets its final name');
  exported('cloud backup is on and the format is mov');
  exported('the cloud backup box appears late, and is on');
  exported('a CapCut without a cloud backup box', { within: 8 });
  refused('cloud backup will not switch off', 'EXPORT_CLOUD_BACKUP_ON', /nothing was exported/);
  // Both are looked at again right before the click that starts: until the last look nothing starts, after it nothing is lost.
  for (const [changed, code] of [['the cloud backup switches itself on', 'EXPORT_CLOUD_BACKUP_ON'], ['the name is forgotten', 'EXPORT_N']]) {
    const ends = [1, 2, 3, 4, 5, 6, 7, 8].map(look => played(`${changed} at look ${look}`));
    for (const r of ends) assert.ok(r.uploads === false && (r.code ? r.starts === 0 && r.code.startsWith(code) : r.started === 'stage-1'), `${r.name}: ${r.code} ${r.started}`);
    assert.deepEqual(ends.map(r => Boolean(r.code)), [true, true, true, false, false, false, false, false]);
  }
  refused('the file is there already', 'EXPORT_STAGE_EXISTS', /stage-1\.mp4/);
});

// 25 Dec 2026: the laptop was closed while the project opened, and the export waited five minutes.
test('a CapCut that closes, or a Mac that is locked, ends the export at once', { skip }, () => {
  assert.ok(refused('the lid is closed in the middle', 'EXPORT_SESSION_LOCKED', /lid closed, before the export had started/).seconds < 4);
  assert.ok(refused('CapCut closes in the middle', 'EXPORT_APP_CLOSED', /closed during the export/).seconds < 4);
});

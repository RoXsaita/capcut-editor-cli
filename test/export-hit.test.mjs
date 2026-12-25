import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const flow = fileURLToPath(new URL('../src/native/flow.swift', import.meta.url));
const source = fs.readFileSync(fileURLToPath(new URL('../src/native/export.swift', import.meta.url)), 'utf8');
const swiftc = spawnSync('swiftc', ['--version'], { encoding: 'utf8' }).status === 0;

test('export clicks a Home card through the pure ancestry check', () => {
  assert.match(source, /cardHitAccepted\(hit: ancestry\(h\), card: ancestry\(e as! AXUIElement\)/);
});

// Chains are element first, then its parents, as CapCut's accessibility tree reports them.
test('a hit on the card, inside it, or on a container it sits in is the card; and when CapCut in front is a wish', { skip: !swiftc && 'swiftc not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-hit-'));
  const main = path.join(dir, 'main.swift');
  fs.writeFileSync(main, `let card = ["card", "grid", "page", "window", "app"]
let cases: [(String, [String], Bool)] = [
  ("flat window hit (Qt stops here)", ["window", "app"], true),
  ("page container", ["page", "window", "app"], true),
  ("the card itself", card, true),
  ("a label inside the card", ["title", "card", "grid", "page", "window", "app"], true),
  ("a CapCut sheet over the card", ["sheet", "window", "app"], false),
  ("another CapCut window", ["popup", "app"], false),
  ("a sibling card", ["card2", "grid", "page", "window", "app"], false),
  ("a sheet's child", ["button", "sheet", "window", "app"], false),
  ("nothing", [], false),
]
var failed = 0
for (name, hit, want) in cases where cardHitAccepted(hit: hit, card: card, same: ==) != want {
  print("FAIL " + name); failed += 1
}
if cardHitAccepted(hit: ["window"], card: [], same: ==) { print("FAIL empty card"); failed += 1 }
// The guard gives the front back to the user's app, until somebody wants to see CapCut.
let fronts: [(String, [Double], Bool, Bool)] = [
  ("CapCut comes by itself when it starts, twice", [1, 2], false, false),
  ("one try later", [30], false, false),
  ("two tries, five seconds apart", [30, 35], false, false),
  ("a second try within two seconds", [30, 31.5], false, true),
  ("a click on its window, also at the start", [1], true, true),
]
for (name, came, clicked, want) in fronts where isWanted(came: came, openSince: 0, clicked: clicked) != want {
  print("FAIL " + name); failed += 1
}
print(failed == 0 ? "OK" : "FAILED")
`);
  const bin = path.join(dir, 'hit');
  const built = spawnSync('swiftc', ['-o', bin, flow, main], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  assert.equal(ran.stdout.trim(), 'OK', ran.stdout + ran.stderr);
});

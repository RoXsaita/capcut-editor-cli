import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captionsUnderPlatform } from '../src/captions.mjs';
import { endcardBox, endcardSpot } from '../src/signature.mjs';
import { blockingFailures, loadRulebook } from '../src/rulebook.mjs';
import { blockExport } from '../src/export.mjs';

const zones = JSON.parse(fs.readFileSync(new URL('../presets/profile.json', import.meta.url))).safeZones.forbidden;
const at = (position, scale = 1) => ({ target_timerange: { start: 1_000_000, duration: 300_000 },
  clip: { scale: { x: scale, y: scale }, transform: { x: 0, y: position / 50 - 1 } } });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-safe-'));

test('a caption under the apps\' own text is found: the old house line, not the new one', () => {
  const under = position => captionsUnderPlatform([{ segments: [at(position)] }], zones).map(x => x.where);
  assert.deepEqual(under(20), ['bottom text']);
  assert.deepEqual(under(27), []);
  assert.deepEqual(under(26), []);
  assert.deepEqual(under(67), []);
  assert.deepEqual(under(81), []);
  assert.deepEqual([under(24.5), under(82)], [[], []], 'the tail of a letter: seen in finished videos, and nothing was hidden');
  assert.deepEqual([under(24), under(83)], [['bottom text'], ['top bar']], 'further out');
  assert.equal(captionsUnderPlatform([{ segments: [at(27, 2)] }], zones).length, 1, 'a bigger word reaches lower');
});

test('the end card is lowered until it clears the top bar', () => {
  const rules = JSON.parse(fs.readFileSync(new URL('../presets/signature.json', import.meta.url)));
  const transform = rules.textSegmentTemplate.clip.transform;
  for (const scale of [2.4, 3]) {
    const spot = endcardSpot('جيميناي', scale, transform, rules.rules.endcard);
    assert.ok(endcardBox('جيميناي', spot.scale, spot.transform).y >= 290, `scale ${scale}`);
  }
});

const book = run => ({ checks: [{ id: 'hidden', why: 'text under the apps', on: 'export', level: 'FAIL', blocks: true, timeoutSeconds: 20, run },
  { id: 'other', why: 'not a blocker', on: 'export', level: 'FAIL', blocks: false, timeoutSeconds: 20, run: ['false'] }] });

test('only checks marked blocks stop an export, and a check that cannot run stops it too', async () => {
  assert.deepEqual(await blockingFailures('/x.mp4', { rulebook: book(['true']) }), []);
  assert.deepEqual((await blockingFailures('/x.mp4', { rulebook: book(['false']) })).map(f => f.id), ['hidden']);
  assert.deepEqual((await blockingFailures('/x.mp4', { rulebook: book(['/no/such/command']) })).map(f => f.id), ['hidden']);
});

test('a blocking check that runs out of time stops the export, even when it exits 0 after the signal', async () => {
  const slow = book(['sh', '-c', 'trap "exit 0" TERM; sleep 5 & wait']);
  slow.checks[0].timeoutSeconds = 0.3;
  const [failure] = await blockingFailures('/x.mp4', { rulebook: slow });
  assert.equal(failure.id, 'hidden');
  assert.match(failure.message, /ETIMEDOUT.*not a pass/);
});

test('a blocking check gets the final file name, and may not ask for {captions}', async () => {
  const run = ['sh', '-c', 'test "$CAPCUTCTL_EXPORT_NAME" = final.mp4'];
  assert.deepEqual(await blockingFailures('/tmp/.stage-1.mp4', { name: 'final.mp4', rulebook: book(run) }), []);
  const dir = temp(), file = path.join(dir, 'rulebook.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, checks: [{ id: 'a', why: 'b', on: 'export', blocks: true, run: ['x', '{captions}'] }] }));
  assert.throws(() => loadRulebook({ file }), /only known in the gate/);
  fs.rmSync(dir, { recursive: true });
});

test('blocks is a boolean and belongs to an export check', () => {
  const dir = temp(), file = path.join(dir, 'rulebook.json');
  const write = check => fs.writeFileSync(file, JSON.stringify({ version: 1, checks: [{ id: 'a', why: 'b', run: ['true'], ...check }] }));
  write({ on: 'draft', blocks: true });
  assert.throws(() => loadRulebook({ file }), /only an export check/);
  write({ on: 'export', blocks: 'yes' });
  assert.throws(() => loadRulebook({ file }), /true or false/);
  write({ on: 'export', blocks: true });
  assert.equal(loadRulebook({ file }).checks[0].blocks, true);
  fs.rmSync(dir, { recursive: true });
});

test('a refused export is kept under another name and never replaces the last good file', () => {
  const dir = temp(), out = path.join(dir, 'a.mp4'), staged = path.join(dir, '.stage.mp4');
  fs.writeFileSync(out, 'good'); fs.writeFileSync(staged, 'bad');
  blockExport(staged, out, []);
  assert.throws(() => blockExport(staged, out, [{ id: 'hidden', message: '3 s' }]), { code: 'EXPORT_BLOCKED' });
  assert.equal(fs.readFileSync(out, 'utf8'), 'good');
  assert.equal(fs.readFileSync(path.join(dir, 'a.BLOCKED.mp4'), 'utf8'), 'bad');
  fs.rmSync(dir, { recursive: true });
});

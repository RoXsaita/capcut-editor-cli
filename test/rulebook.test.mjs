import './helpers/neutral-profile.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyRulebook, askChecks, forbiddenHits, loadRulebook, normText } from '../src/rulebook.mjs';
import { finaliseReport, gateText } from '../src/gate.mjs';

const US = s => Math.round(s * 1e6);
const doc = texts => ({
  materials: { texts: texts.map((t, i) => ({ id: `T${i}`, content: JSON.stringify({ text: t }) })) },
  tracks: [{ type: 'text', name: 'captions', segments: texts.map((_, i) => ({ id: `S${i}`, material_id: `T${i}`,
    target_timerange: { start: US(i), duration: US(1) } })) }],
});
const report = () => ({ checks: [], metrics: {}, scope: 'test' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-test-'));
/** A check that is a shell script: $1 is the file with the captions, $2 the film of an export check. */
const sh = (id, script, over) => ({ id, run: ['sh', '-c', script, 'sh', '{captions}', ...(over?.on === 'export' ? ['{video}'] : [])], on: 'draft', level: 'FAIL', ...over });
const book = over => ({ file: '/x/rulebook.json', forbiddenText: [], checks: [], checklist: [], ...over });

test('forbidden text matches case, Eastern digits and phone formatting', () => {
  assert.equal(normText('  JANE   Doe '), 'jane doe');
  const terms = [{ text: 'jane.doe@example.com' }, { text: '+00 600 123 456', label: 'phone' }];
  const hits = forbiddenHits([{ text: 'mail JANE.DOE@Example.com now' }, { text: 'call ٠٠ ٦٠٠-١٢٣-٤٥٦' }, { text: 'nothing here' }], terms);
  assert.deepEqual(hits.map(h => h.term), ['jane.doe@example.com', 'phone']);
});

test('a forbidden term in a caption fails the gate; a clean draft passes', async () => {
  const r = await applyRulebook(report(), { doc: doc(['hello', 'write to jane.doe@example.com']), rulebook: book({ forbiddenText: [{ text: 'jane.doe@example.com' }] }) });
  finaliseReport(r);
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /jane\.doe@example\.com" in text on track "captions" at 1s/);
  const ok = finaliseReport(await applyRulebook(report(), { doc: doc(['hello']), rulebook: book({ forbiddenText: [{ text: 'jane' }] }) }));
  assert.equal(ok.verdict, 'PASS');
});

test('the export transcript is matched too', async () => {
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['hi']), rulebook: book({ forbiddenText: [{ text: 'Doe' }] }),
    speech: { words: [{ word: 'my', start: 1 }, { word: 'name', start: 1.2 }, { word: 'doe', start: 1.4 }] } }));
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /spoken in the export/);
});

// Found in review, 25 Dec 2026: ffmpeg takes its input for keys. The captions of a film held a "q", and a check that read each picture stopped there and said "clean".
test('a check gets the caption text as a file, or as its input when it names no file; a non-zero exit fails, a WARN level only warns', async () => {
  const none = 'test -z "$(cat)"', run = (script, ...named) => ({ run: ['sh', '-c', script, 'sh', ...named] });
  const checks = [sh('a', `test "$(cat "$1")" = "one two" && ${none}`),
    sh('b', '', { level: 'WARN', ...run('test "$(cat)" = "one two" && echo "BLOCKED: 1 word" >&2; exit 4') }),
    sh('c', '', run(`test -z "$1" && ${none}`, '{project}'))];
  const draft = doc(['one', 'two', 'A TITLE']);
  draft.tracks.push({ type: 'text', name: 'titles', segments: draft.tracks[0].segments.splice(2) });
  const r = finaliseReport(await applyRulebook(report(), { doc: draft, rulebook: book({ checks }) }));
  for (const id of ['rule:a', 'rule:c']) assert.equal(r.checks.find(c => c.id === id).ok, true, id);
  const b = r.checks.find(c => c.id === 'rule:b');
  assert.equal(b.ok, false);
  assert.match(b.message, /exit 4: BLOCKED: 1 word/);
  assert.equal(r.verdict, 'WARN');
});

test('checks run side by side, and one that has answered about this film is not asked again', async () => {
  const dir = tmp(), film = path.join(dir, 'film.mp4');
  fs.writeFileSync(film, '');
  // Each waits for the file that the other one writes.
  const meet = (own, other) => `touch "${dir}/${own}"; for i in $(seq 200); do test -e "${dir}/${other}" && exit 0; sleep 0.05; done; exit 1`;
  const checks = [sh('one', meet('1', '2'), { on: 'export' }), sh('two', meet('2', '1'), { on: 'export' }), sh('three', 'exit 1', { on: 'export', why: 'his note' })];
  const answers = new Map([['three', { ok: true, message: 'asked before' }]]);
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks }), video: film, answers }));
  assert.deepEqual(r.checks.map(c => [c.id, c.ok]), [['rule:one', true], ['rule:two', true], ['rule:three', true]]);
  assert.equal(r.checks[2].message, 'his note — asked before');
});

/** The answer of one check that runs this script. */
const ask = async (script, over) => (await askChecks([sh('x', script, over)], { doc: doc(['x']) })).get('x');

test('a long answer of a check keeps its first finding and its last line', async () => {
  const said = `FAIL 12.4 s: a caption over the face\n${'detail '.repeat(200)}\nTypeError: the reason of a crash`;
  const { message } = await ask(`echo '${said}'; exit 1`);
  assert.match(message, /^exit 1: FAIL 12\.4 s: a caption over the face/);
  assert.match(message, / … .*TypeError: the reason of a crash$/s);
  assert.ok(message.length < 430);
});

test('only a check that says no refuses a film; one that crashed, was stopped or says "I could not check" has no answer', async () => {
  const answer = async script => { const { ok, notRun = false } = await ask(script); return ok ? 'yes' : notRun ? 'no answer' : 'no'; };
  assert.deepEqual(await Promise.all([0, 1, 4, 2, 3, 126, 127].map(status => answer(`exit ${status}`))), ['yes', 'no', 'no', ...Array(4).fill('no answer')]);
  assert.equal(await answer('kill -9 $$'), 'no answer');
  assert.equal(await answer(`echo 'Traceback (most recent call last):\n  File "x.py", line 1\nImportError: cv2' >&2; exit 1`), 'no answer');
  assert.equal(await answer(`echo 'x.mjs:1\nTypeError: x is not a function\n\nNode.js v22.22.3' >&2; exit 1`), 'no answer');
  assert.equal(await answer('echo "12.4 s: a name on the screen" >&2; exit 1'), 'no');
});

test('a check that runs out of time has not passed, even when it exits 0 after the signal', async () => {
  const late = await ask('trap "exit 0" TERM; sleep 5 & wait', { timeoutSeconds: 0.3 });
  assert.equal(late.ok || !late.notRun, false);
  assert.match(late.message, /ETIMEDOUT.*not a pass/);
});

test('a check that cannot run fails closed; an export check waits for the video', async () => {
  const odd = path.join(tmp(), 'odd');
  fs.writeFileSync(odd, '');
  const checks = [{ id: 'gone', run: ['/no/such/tool'], on: 'draft', level: 'FAIL' }, sh('frames', 'test -f "$2" && test -z "$(cat)"', { on: 'export' }),
    { id: 'early', run: ['test', '-f', '{video}'], on: 'draft', level: 'FAIL' }, { id: 'odd', run: [path.join(odd, 'tool')], on: 'draft', level: 'FAIL' }, sh('no', 'echo a private name; exit 1')];
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks }) }));
  assert.equal(r.verdict, 'FAIL');
  for (const id of ['rule:gone', 'rule:odd']) assert.match(r.checks.find(c => c.id === id).message, /not a pass/);
  assert.match(r.checks.find(c => c.id === 'rule:no').message, /a private name/, 'one that cannot start takes no other answer away');
  for (const id of ['rule:frames', 'rule:early']) assert.equal(r.checks.find(c => c.id === id).level, 'NOTE', id);
  const video = path.join(tmp(), 'out.mp4');
  fs.writeFileSync(video, '');
  const seen = await applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks: [checks[1]] }), video });
  assert.equal(seen.checks[0].ok, true, seen.checks[0].message);
});

test('checklist items print as eye lines and never block', async () => {
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checklist: ['Outfit matches the real clips.'] }) }));
  assert.equal(r.verdict, 'PASS');
  assert.match(gateText({ ...r, duration: 1, profile: 'p' }), /eye  eye:1 +Outfit matches the real clips\./);
});

test('no rulebook adds no check; a broken one is refused', async () => {
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), rulebook: null }));
  assert.equal(r.checks.length, 0);
  assert.match(gateText({ ...r, duration: 1, profile: 'p' }), /no rulebook/);
  const dir = tmp();
  const f = path.join(dir, 'rulebook.json');
  fs.writeFileSync(f, JSON.stringify({ checks: [{ id: 'x' }] }));
  assert.throws(() => loadRulebook({ file: f }), /id and a run list/);
  fs.writeFileSync(f, JSON.stringify({ checks: [{ id: 'x', run: ['a'], on: 'later' }] }));
  assert.throws(() => loadRulebook({ file: f }), /draft or export/);
  assert.throws(() => loadRulebook({ file: path.join(dir, 'none.json') }), /no rulebook/);
  fs.writeFileSync(f, JSON.stringify({ forbiddenText: ['a'], checklist: ['b'] }));
  const ok = loadRulebook({ file: f });
  assert.deepEqual([ok.forbiddenText[0].text, ok.checklist[0].text], ['a', 'b']);
});

test('the shipped template loads and names no real person', () => {
  const t = loadRulebook({ file: new URL('../presets/rulebook.template.json', import.meta.url).pathname });
  assert.ok(t.forbiddenText.every(x => /example|\+00/i.test(x.text)));
});

test('a name matches as a whole word unless the term asks for a substring', () => {
  const texts = [{ text: 'that does it' }, { text: 'John Doe here' }];
  assert.deepEqual(forbiddenHits(texts, [{ text: 'Doe' }]).map(h => h.text), ['John Doe here']);
  assert.equal(forbiddenHits(texts, [{ text: 'doe', match: 'substring' }]).length, 2);
});

test('a broken rulebook FAILs the gate instead of throwing; a named path that is gone is an error', async () => {
  const dir = tmp();
  const f = path.join(dir, 'rulebook.json');
  fs.writeFileSync(f, '{ broken');
  const r = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), file: f }));
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /could not read rulebook/);
  fs.writeFileSync(f, JSON.stringify({ checklist: ['ok', null] }));
  assert.throws(() => loadRulebook({ file: f }), /checklist entry needs a text/);
  const before = process.env.CAPCUTCTL_RULEBOOK;
  process.env.CAPCUTCTL_RULEBOOK = path.join(dir, 'moved.json');
  try { assert.throws(() => loadRulebook(), /no rulebook at/); }
  finally { if (before === undefined) delete process.env.CAPCUTCTL_RULEBOOK; else process.env.CAPCUTCTL_RULEBOOK = before; }
});

test('export checks fail when the video is gone or the X-ray is another project\'s', async () => {
  const ran = path.join(tmp(), 'ran'), checks = [sh('frames', `touch "${ran}"`, { on: 'export' })];
  const gone = finaliseReport(await applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks }), video: '/nowhere/out.mp4' }));
  assert.match(gone.checks.find(c => c.id === 'rule:frames').message, /not on disk/);
  assert.equal(gone.verdict, 'FAIL');
  const video = path.join(tmp(), 'out.mp4');
  fs.writeFileSync(video, '');
  const foreign = { checks: [{ id: 'xray-draft', level: 'FAIL', ok: false, message: 'another project' }], metrics: {}, scope: '' };
  const r = finaliseReport(await applyRulebook(foreign, { doc: doc(['x']), rulebook: book({ checks }), video }));
  assert.match(r.checks.find(c => c.id === 'rule:frames').message, /another project/);
  assert.equal(fs.existsSync(ran), false, 'it must not run');
});

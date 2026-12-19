import './helpers/neutral-profile.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyRulebook, forbiddenHits, loadRulebook, normText } from '../src/rulebook.mjs';
import { finaliseReport, gateText } from '../src/gate.mjs';

const US = s => Math.round(s * 1e6);
const doc = texts => ({
  materials: { texts: texts.map((t, i) => ({ id: `T${i}`, content: JSON.stringify({ text: t }) })) },
  tracks: [{ type: 'text', name: 'captions', segments: texts.map((_, i) => ({ id: `S${i}`, material_id: `T${i}`,
    target_timerange: { start: US(i), duration: US(1) } })) }],
});
const report = () => ({ checks: [], metrics: {}, scope: 'test' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-test-'));
const book = over => ({ file: '/x/rulebook.json', forbiddenText: [], checks: [], checklist: [], ...over });

test('forbidden text matches case, Eastern digits and phone formatting', () => {
  assert.equal(normText('  JANE   Doe '), 'jane doe');
  const terms = [{ text: 'jane.doe@example.com' }, { text: '+00 600 123 456', label: 'phone' }];
  const hits = forbiddenHits([{ text: 'mail JANE.DOE@Example.com now' }, { text: 'call ٠٠ ٦٠٠-١٢٣-٤٥٦' }, { text: 'nothing here' }], terms);
  assert.deepEqual(hits.map(h => h.term), ['jane.doe@example.com', 'phone']);
});

test('a forbidden term in a caption fails the gate; a clean draft passes', () => {
  const r = applyRulebook(report(), { doc: doc(['hello', 'write to jane.doe@example.com']), rulebook: book({ forbiddenText: [{ text: 'jane.doe@example.com' }] }) });
  finaliseReport(r);
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /jane\.doe@example\.com" in text on track "captions" at 1s/);
  const ok = finaliseReport(applyRulebook(report(), { doc: doc(['hello']), rulebook: book({ forbiddenText: [{ text: 'jane' }] }) }));
  assert.equal(ok.verdict, 'PASS');
});

test('the export transcript is matched too', () => {
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['hi']), rulebook: book({ forbiddenText: [{ text: 'Doe' }] }),
    speech: { words: [{ word: 'my', start: 1 }, { word: 'name', start: 1.2 }, { word: 'doe', start: 1.4 }] } }));
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /spoken in the export/);
});

test('check commands get the caption text; a non-zero exit fails, a WARN level only warns', () => {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts.input, file: fs.readFileSync(args.at(-1), 'utf8') });
    return { status: cmd === 'bad' ? 4 : 0, stdout: '', stderr: cmd === 'bad' ? 'BLOCKED: 1 word' : '' };
  };
  const checks = [{ id: 'a', run: ['good', '{captions}'], on: 'draft', level: 'FAIL' },
    { id: 'b', run: ['bad', '{captions}'], on: 'draft', level: 'WARN' }];
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['one', 'two']), rulebook: book({ checks }), spawn }));
  assert.equal(calls[0].input, 'one two');
  assert.equal(calls[0].file, 'one two\n');
  assert.equal(r.checks.find(c => c.id === 'rule:a').ok, true);
  const b = r.checks.find(c => c.id === 'rule:b');
  assert.equal(b.ok, false);
  assert.match(b.message, /exit 4: BLOCKED: 1 word/);
  assert.equal(r.verdict, 'WARN');
});

test('a check that cannot run fails closed; an export check waits for the video', () => {
  const spawn = () => ({ error: Object.assign(new Error('nope'), { code: 'ENOENT' }) });
  const checks = [{ id: 'gone', run: ['missing-tool'], on: 'draft', level: 'FAIL' },
    { id: 'frames', run: ['scan', '{video}'], on: 'export', level: 'FAIL' }];
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks }), spawn }));
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks.find(c => c.id === 'rule:gone').message, /not a pass/);
  assert.equal(r.checks.find(c => c.id === 'rule:frames').level, 'NOTE');
  let seen;
  const video = path.join(tmp(), 'out.mp4');
  fs.writeFileSync(video, '');
  applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks: [checks[1]] }), video,
    spawn: (cmd, args) => { seen = args; return { status: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(seen, [video]);
});

test('checklist items print as eye lines and never block', () => {
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checklist: ['Outfit matches the real clips.'] }) }));
  assert.equal(r.verdict, 'PASS');
  assert.match(gateText({ ...r, duration: 1, profile: 'p' }), /eye  eye:1 +Outfit matches the real clips\./);
});

test('no rulebook adds no check; a broken one is refused', () => {
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['x']), rulebook: null }));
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

test('a broken rulebook FAILs the gate instead of throwing; a named path that is gone is an error', () => {
  const dir = tmp();
  const f = path.join(dir, 'rulebook.json');
  fs.writeFileSync(f, '{ broken');
  const r = finaliseReport(applyRulebook(report(), { doc: doc(['x']), file: f }));
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.checks[0].message, /could not read rulebook/);
  fs.writeFileSync(f, JSON.stringify({ checklist: ['ok', null] }));
  assert.throws(() => loadRulebook({ file: f }), /checklist entry needs a text/);
  const before = process.env.CAPCUTCTL_RULEBOOK;
  process.env.CAPCUTCTL_RULEBOOK = path.join(dir, 'moved.json');
  try { assert.throws(() => loadRulebook(), /no rulebook at/); }
  finally { if (before === undefined) delete process.env.CAPCUTCTL_RULEBOOK; else process.env.CAPCUTCTL_RULEBOOK = before; }
});

test('export checks fail when the video is gone or the X-ray is another project\'s', () => {
  const checks = [{ id: 'frames', run: ['scan', '{video}'], on: 'export', level: 'FAIL' }];
  const spawn = () => { throw new Error('must not run'); };
  const gone = finaliseReport(applyRulebook(report(), { doc: doc(['x']), rulebook: book({ checks }), video: '/nowhere/out.mp4', spawn }));
  assert.match(gone.checks.find(c => c.id === 'rule:frames').message, /not on disk/);
  assert.equal(gone.verdict, 'FAIL');
  const video = path.join(tmp(), 'out.mp4');
  fs.writeFileSync(video, '');
  const foreign = { checks: [{ id: 'xray-draft', level: 'FAIL', ok: false, message: 'another project' }], metrics: {}, scope: '' };
  const r = finaliseReport(applyRulebook(foreign, { doc: doc(['x']), rulebook: book({ checks }), video, spawn }));
  assert.match(r.checks.find(c => c.id === 'rule:frames').message, /another project/);
});

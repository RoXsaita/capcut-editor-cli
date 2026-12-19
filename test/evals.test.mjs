import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { evalsText, judge, runEvals } from '../src/evals.mjs';

test('judge: exit, exact output, nonzero and includes', () => {
  assert.deepEqual(judge({ exit: 0, stdout: 'gidir' }, { status: 0, stdout: 'gidir\n', stderr: '' }), []);
  assert.match(judge({ stdout: 'gidir' }, { status: 0, stdout: 'qadar', stderr: '' })[0], /wanted "gidir"/);
  assert.deepEqual(judge({ exit: 'nonzero', stderrIncludes: 'refused' }, { status: 5, stdout: '', stderr: 'tool: refused' }), []);
  assert.match(judge({ exit: 'nonzero' }, { status: 0, stdout: '', stderr: '' })[0], /exit 0, wanted nonzero/);
  assert.match(judge({ exit: 0 }, { error: Object.assign(new Error('x'), { code: 'ENOENT' }) })[0], /did not run: ENOENT/);
});

test('runEvals scores by rule and lists each miss with its source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-test-'));
  const file = path.join(dir, 'cases.json');
  fs.writeFileSync(file, JSON.stringify({ cases: [
    { id: 'spell-1', rule: 'pronunciation', source: 'note, 16 Dec', run: ['spell', 'qadar'], expect: { stdout: 'gidir' } },
    { id: 'spell-2', rule: 'pronunciation', run: ['spell', 'tariq'], expect: { stdout: 'tareeg' } },
    { id: 'tone-1', rule: 'voice', run: ['tts', '--lively'], expect: { exit: 'nonzero' } },
  ] }));
  const spawn = (cmd, args) => (cmd === 'spell'
    ? { status: 0, stdout: args[0] === 'qadar' ? 'gidir' : 'tariq', stderr: '' }
    : { status: 5, stdout: '', stderr: 'refused' });
  const r = runEvals({ file, spawn });
  assert.equal(r.passed, 2);
  assert.equal(r.total, 3);
  assert.equal(r.score, 66.7);
  assert.deepEqual(r.byRule.pronunciation, { passed: 1, total: 2 });
  assert.match(evalsText(r), /MISS spell-2: printed "tariq", wanted "tareeg"/);
});

test('a cases file with a duplicate id or no run is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-test-'));
  const file = path.join(dir, 'cases.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'a', run: ['x'], expect: {} }, { id: 'a', run: ['x'], expect: {} }]));
  assert.throws(() => runEvals({ file }), /used twice/);
  fs.writeFileSync(file, JSON.stringify([{ id: 'a', expect: {} }]));
  assert.throws(() => runEvals({ file }), /needs id, run/);
});

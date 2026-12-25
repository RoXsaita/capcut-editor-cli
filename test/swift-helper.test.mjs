import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { visionHelper } from '../src/native.mjs';
import { resolvePython } from '../src/python.mjs';

/** The Swift helpers have one builder for each language; both must make and find the same file. No Swift runs here. */

const TOOLS = fileURLToPath(new URL('../tools/', import.meta.url));
const python = (source, env) => spawnSync(resolvePython().executable, ['-I', '-c',
  'import sys; sys.path.insert(0, sys.argv[1]); from swift_helper import helper_path; print(helper_path(sys.argv[2]))', TOOLS, source],
{ encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent', ...env } });

/** A folder of its own for the state, never the one that the other tests share. */
function inFolder(t, key) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-swift-')), { CAPCUTCTL_STATE_DIR: state, HOME: home } = process.env;
  t.after(() => {
    if (state == null) delete process.env.CAPCUTCTL_STATE_DIR; else process.env.CAPCUTCTL_STATE_DIR = state;
    process.env.HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.CAPCUTCTL_STATE_DIR;
  process.env[key] = dir;
  return dir;
}

for (const [key, folder] of [['CAPCUTCTL_STATE_DIR', 'bin'], ['HOME', '.capcutctl/bin']]) {
  test(`a helper is built once, and Node and Python find the same file (${key})`, t => {
    const dir = inFolder(t, key), built = [];
    const compiler = (command, args) => { built.push(args); fs.writeFileSync(args.at(-1), 'a program'); return { status: 0 }; };
    const helper = visionHelper('ocr', compiler);
    assert.match(path.relative(dir, helper), new RegExp(`^${folder}/ocr-[0-9a-f]{12}$`));
    assert.equal(visionHelper('ocr', compiler), helper);
    // Compiled under its own name: macOS keeps what it prepared for a program under that name.
    assert.deepEqual(built.map(args => args.map(arg => path.basename(arg))), [['-O', 'ocr.swift', '-o', path.basename(helper)]]);
    assert.deepEqual(fs.readdirSync(path.dirname(helper)), [path.basename(helper)], 'no half file stays');
    const same = python('vision/ocr.swift', { [key]: dir });      // it has no compiler: it can only find the file of Node
    assert.equal(same.stdout.trim(), helper, same.stderr);
  });
}

test('without a Swift compiler both say what to install, and why a build failed is said', t => {
  const dir = inFolder(t, 'CAPCUTCTL_STATE_DIR');
  const say = result => { try { return visionHelper('face', () => result); } catch (error) { return error; } };
  const missing = /^(SWIFT_BUILD: )?this needs macOS and its command line tools\. On a Mac, run: xcode-select --install\n?$/;
  assert.match(say({ error: Object.assign(new Error('x'), { code: 'ENOENT' }) }).message, missing);
  assert.match(say({ status: 1, stderr: 'xcrun: error: invalid active developer path' }).message, missing);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'bin')), []);
  const alone = python('vision/face.swift', { CAPCUTCTL_STATE_DIR: dir });
  assert.equal(alone.status, 1);
  assert.match(alone.stderr, missing);
  if (process.platform === 'darwin') assert.match(say({ status: 1, stderr: 'face.swift:3:1: error: no such name' }).message, /^SWIFT_BUILD: face did not compile: .*no such name/);
});

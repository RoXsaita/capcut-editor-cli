import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  ctaPatternEnv,
  hasEditorialDecision,
  isInPlaceCut,
  main,
  parseArgs,
  setOutput,
} from '../src/cli.mjs';
import { resolvePython } from '../src/python.mjs';
import { writeCliProject } from './helpers/cli-project.mjs';
import { buildProject } from './helpers/polish-project.mjs';
import { applySpec } from '../src/core.mjs';
import { startStage } from '../src/stage.mjs';

/**
 * A stand-in interpreter for the Python handoff tests.
 *
 * Since the runtime contract landed, the CLI no longer spawns whatever `python3` PATH
 * offers — it resolves a declared interpreter and proves it can import what the tool needs.
 * So a shim has to answer the two probes src/python.mjs makes before it is handed a script:
 * a version query (`-c SCRIPT`) and an import query (`-c SCRIPT mod...`). Tests then point
 * CAPCUTCTL_PYTHON at the shim, which is the documented override rather than a PATH trick.
 */
function writeFakePython(file, bodyLines = []) {
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "if (args[0] === '-c') {",
    // Two arguments is the version probe; anything more is the import probe, and this
    // interpreter claims to import everything so the tool under test is actually reached.
    "  if (args.length === 2) process.stdout.write(JSON.stringify({ v: [3, 12, 0], x: process.argv[1] }));",
    "  else process.stdout.write('[]');",
    '  process.exit(0);',
    '}',
    ...bodyLines,
  ].join('\n'));
  fs.chmodSync(file, 0o755);
}


test('main cut --into builds the recut spec and allowlists Python arroll flags', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-cli-main-'));
  const media = path.join(temp, 'face.mp4');
  const log = path.join(temp, 'python-args.json');
  const review = path.join(temp, 'decisions.json');
  fs.writeFileSync(media, 'fixture media');
  fs.writeFileSync(review, '{}');
  const project = writeCliProject(temp, media);
  const fakePython = path.join(temp, 'python3');
  writeFakePython(fakePython, [
    "fs.writeFileSync(process.env.CAPCUT_TEST_ARG_LOG, JSON.stringify(args));",
    "const media = path.resolve(args[1]);",
    "const stem = path.basename(media).replace(/\\.[^.]+$/, '');",
    "fs.writeFileSync(path.join(path.dirname(media), stem + '.plan.json'), JSON.stringify({",
    "  media, fps: 30, kept: [0], duration: 2, lint: [],",
    "  timeline: [{ beat: 0, tl_in: 0, tl_out: 2, src_in: 0, dur: 2 }],",
    "  handoff: { operations: [{ op: 'clip.fade', at: 0, in: 0.067, out: 0.067 }] }",
    "}));",
  ]);

  const previousPython = process.env.CAPCUTCTL_PYTHON;
  const previousLog = process.env.CAPCUT_TEST_ARG_LOG;
  const previousCwd = process.cwd();
  let stdout = '';
  const results = [];
  const pythonArgs = [];
  const applied = [];
  process.env.CAPCUTCTL_PYTHON = fakePython;
  resolvePython({ refresh: true });
  process.env.CAPCUT_TEST_ARG_LOG = log;
  const restoreOutput = setOutput(chunk => { stdout += String(chunk); return true; });
  try {
    await main([
      'cut', media, '--into', project, '--keep', '0', '--force',
      '--force-running', '--no-backup', '--root', temp,
    ], {
      applySpec: (directory, spec, options) => {
        applied.push({ directory, spec, options });
        return { committed: true, project: directory, result: [] };
      },
    });
    results.push(JSON.parse(stdout));
    pythonArgs.push(JSON.parse(fs.readFileSync(log, 'utf8')));

    stdout = '';
    process.chdir(project);
    await main([
      'cut', media, '--in-place', '--keep', '0', '--force',
      '--force-running', '--no-backup',
    ], {
      applySpec: (directory, spec, options) => {
        applied.push({ directory, spec, options });
        return { committed: true, project: directory, result: [] };
      },
    });
    results.push(JSON.parse(stdout));
    pythonArgs.push(JSON.parse(fs.readFileSync(log, 'utf8')));

    stdout = '';
    await main([
      'cut', media, '--into', project, '--review', review, '--dry-run',
      '--force-running', '--no-backup', '--root', temp,
    ], {
      applySpec: (directory, spec, options) => {
        applied.push({ directory, spec, options });
        return { committed: false, project: directory, result: [] };
      },
    });
    results.push(JSON.parse(stdout));
    pythonArgs.push(JSON.parse(fs.readFileSync(log, 'utf8')));
  } finally {
    process.chdir(previousCwd);
    restoreOutput();
    if (previousPython == null) delete process.env.CAPCUTCTL_PYTHON;
    else process.env.CAPCUTCTL_PYTHON = previousPython;
    resolvePython({ refresh: true });
    if (previousLog == null) delete process.env.CAPCUT_TEST_ARG_LOG;
    else process.env.CAPCUT_TEST_ARG_LOG = previousLog;
    fs.rmSync(temp, { recursive: true, force: true });
  }

  assert.equal(results.length, 3);
  assert.equal(results.slice(0, 2).every(result => result.result.committed), true);
  assert.equal(results[2].result.committed, false);
  assert.equal(applied.length, 3);
  assert.equal(applied.every(call => call.spec.operations[0].op === 'cut.recut'), true);
  assert.equal(applied.every(call => call.spec.operations[0].contract === 'cut.recut.v1'), true);
  for (const [index, args] of pythonArgs.entries()) {
    if (index < 2) {
      assert.ok(args.includes('--keep'));
      assert.ok(args.includes('--force'));
    }
    for (const forbidden of ['--into', '--in-place', '--root', '--force-running', '--no-backup']) {
      assert.equal(args.includes(forbidden), false, `Python must not receive ${forbidden}`);
    }
  }
  const reviewArgs = pythonArgs[2];
  assert.equal(reviewArgs.includes('--keep'), false);
  assert.deepEqual(reviewArgs.slice(reviewArgs.indexOf('--review'), reviewArgs.indexOf('--review') + 2), [
    '--review', review,
  ]);
});

test('direct cut --project forwards review and dry-run flags to the Python editor', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-cli-project-'));
  const media = path.join(temp, 'face.mp4');
  const review = path.join(temp, 'decisions.json');
  const log = path.join(temp, 'python-args.json');
  const fakePython = path.join(temp, 'python3');
  fs.writeFileSync(media, 'fixture media');
  fs.writeFileSync(review, '{}');
  writeFakePython(fakePython, [
    "fs.writeFileSync(process.env.CAPCUT_TEST_ARG_LOG, JSON.stringify(args));",
  ]);

  const run = spawnSync(process.execPath, [
    path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs'),
    'cut', media, '--review', review, '--project', 'A-roll Review', '--dry-run',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CAPCUTCTL_PYTHON: fakePython,
      CAPCUT_TEST_ARG_LOG: log,
    },
  });
  try {
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const args = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(args[1], media);
    assert.deepEqual(args.slice(args.indexOf('--review'), args.indexOf('--review') + 2), [
      '--review', review,
    ]);
    assert.deepEqual(args.slice(args.indexOf('--project'), args.indexOf('--project') + 2), [
      '--project', 'A-roll Review',
    ]);
    assert.ok(args.includes('--dry-run'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('preview rejects zero and non-finite FPS instead of silently using 6', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-preview-fps-'));
  const project = path.join(temp, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'draft_info.json'), '{}');
  try {
    for (const fps of ['0', 'Infinity', '-1']) {
      const run = spawnSync(process.execPath, [
        path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs'),
        'preview', '--project', project, '--fps', fps,
      ], { encoding: 'utf8' });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /preview requires --fps greater than zero/);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('preview forwards bounded proxy controls to the streamed QA worker', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-preview-options-'));
  const project = path.join(temp, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'draft_info.json'), '{}');
  const log = path.join(temp, 'args.json');
  const fakePython = path.join(temp, 'python3');
  writeFakePython(fakePython, [
    "fs.writeFileSync(process.env.CAPCUT_TEST_ARG_LOG, JSON.stringify(args));",
  ]);
  try {
    const run = spawnSync(process.execPath, [
      path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs'),
      'preview', '--project', project, '--out', path.join(temp, 'review.mp4'), '--fps', '6',
      '--from', '2', '--to', '5', '--resolution', '540x960', '--native', '--no-cache', '--no-grade',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAPCUTCTL_PYTHON: fakePython,
        CAPCUT_TEST_ARG_LOG: log,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const args = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.ok(args.includes('--resolution') && args.includes('540x960'));
    assert.ok(args.includes('--native'));
    assert.ok(args.includes('--no-cache'));
    assert.ok(args.includes('--no-grade'));
    assert.deepEqual(args.slice(args.indexOf('--from'), args.indexOf('--from') + 2), ['--from', '2']);
    assert.deepEqual(args.slice(args.indexOf('--to'), args.indexOf('--to') + 2), ['--to', '5']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('a refusal on the command line starts with its code, once', () => {
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-codes-')), bad = path.join(root, 'bad.json');
  fs.mkdirSync(path.join(root, 'P'));
  fs.writeFileSync(path.join(root, 'P', 'draft_info.json'), JSON.stringify({ materials: {}, tracks: [] }));
  fs.writeFileSync(bad, '{bad');
  try {
    for (const [args, start] of [
      [['nosuchcmd'], 'UNKNOWN_COMMAND: Unknown command: nosuchcmd'],
      [['alpha', path.join(root, 'none.mov')], 'MEDIA_MISSING: no such media:'],
      [['captions', '--project', 'P', '--root', root, '--cues', bad], 'INVALID_JSON: Invalid JSON:'],
      [['captions', '--project', 'P', '--root', root, '--cues', bad, '--track', '1'], 'CAPTION_INPUT: --cues uses'],
    ]) {
      const run = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
      assert.notEqual(run.status, 0);
      assert.ok(run.stderr.startsWith(start), run.stderr);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('help and layout list expose the supported screen and automatic QA surface', async () => {
  let output = '';
  const restoreOutput = setOutput(chunk => { output += String(chunk); return true; });
  try {
    await main(['help', '--all']);
    assert.match(output, /--at-cuts/);
    assert.match(output, /--at-scenes/);
    assert.match(output, /--at-broll/);
    assert.match(output, /--resolution 360x640/);
    assert.match(output, /--no-cache/);
    assert.match(output, /layout screen.*--media FILE/);
    assert.match(output, /--src S.*--src-dur S/);

    output = '';
    await main(['layout', 'list']);
    const rows = JSON.parse(output);
    // Named as `layout <name>` accepts it, so a reader can copy the row straight into a command.
    assert.ok(rows.some(row => row.name === 'screen' && row.preset === 'screenRecording'));
    assert.ok(rows.some(row => row.name === 'full-face'));
  } finally {
    restoreOutput();
  }
});

test('the check script syntax-checks every shipped src module', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts.check, /src\/\*\.mjs/);
});

test('bootstrap version works and failed JSON preflight remains branchable by exit code', () => {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), pkg.version);

  const missing = path.join(os.tmpdir(), `capcutctl-missing-${process.pid}`);
  const preflight = spawnSync(process.execPath, [cli, 'preflight', '--root', missing, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(preflight.status, 1, preflight.stderr || preflight.stdout);
  assert.equal(JSON.parse(preflight.stdout).ok, false);

  for (const argv of [['preflight', '--jsoon', 'yes'], ['preflight', 'extra']]) {
    const invalid = spawnSync(process.execPath, [cli, ...argv], { encoding: 'utf8' });
    assert.equal(invalid.status, 2, invalid.stderr || invalid.stdout);
  }
});

test('status preserves unknown process state and rejects ignored arguments', () => {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs');
  // Without pgrep on PATH the probe cannot answer; ASSUME_RUNNING would answer for it.
  const { CAPCUTCTL_ASSUME_RUNNING: _assumed, ...env } = process.env;
  const unknown = spawnSync(process.execPath, [cli, 'status', '--json'], {
    encoding: 'utf8', env: { ...env, PATH: '' },
  });
  assert.equal(unknown.status, 3, unknown.stderr || unknown.stdout);
  const payload = JSON.parse(unknown.stdout);
  assert.equal(payload.state, 'unknown');
  assert.equal(payload.closed, false);
  assert.equal(payload.ok, false);

  for (const argv of [
    ['status', 'extra'],
    ['status', '--jsoon', 'yes'],
    ['status', '--timeout', '1'],
    ['status', '--wait-for-close', '--timeout', 'nope'],
  ]) {
    const invalid = spawnSync(process.execPath, [cli, ...argv], { encoding: 'utf8' });
    assert.equal(invalid.status, 2, invalid.stderr || invalid.stdout);
  }
});


test('cut --into=P routes to the transactional recut, and --recover-beat alone is a decision', () => {
  const args = parseArgs(['cut', 'v.mp4', '--into=P', '--recover-beat=3:out=0.8']);
  assert.equal(args.into, 'P');
  assert.deepEqual(args.recoverBeat, ['3:out=0.8']);
  // `--into=P` used to miss the router and reach aroll.py, which laid fades over the old cut.
  assert.equal(isInPlaceCut(['cut', 'v.mp4', '--into=P']), true);
  assert.equal(isInPlaceCut(['cut', 'v.mp4', '--in-place']), true);
  assert.equal(isInPlaceCut(['cut', 'v.mp4', '--project', 'P']), false);
  assert.equal(hasEditorialDecision({ recoverBeat: ['3:out=0.8'] }), true);
  assert.equal(hasEditorialDecision({ trimBeat: [] }), false);
  assert.equal(hasEditorialDecision({}), false);
  // A boolean given a value is a mistake, not `true`.
  assert.throws(() => parseArgs(['cut', 'v.mp4', '--force=yes']), error => error.exitCode === 2);
});

test('aroll.py refuses --into unless capcutctl cut routed it there', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-aroll-into-'));
  try {
    const media = path.join(temp, 'face.mp4');
    fs.writeFileSync(media, 'fixture media');
    const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'tools', 'aroll.py');
    const env = { ...process.env };
    delete env.CAPCUTCTL_IN_PLACE_CUT;
    const run = spawnSync(resolvePython().executable, [script, media, '--into', path.join(temp, 'project'), '--keep', '0'],
      { encoding: 'utf8', env });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /capcutctl cut VIDEO --into PROJECT/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Python tools call back into THIS capcutctl, and cut forwards --root and --force-running', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-tool-env-'));
  const media = path.join(temp, 'face.mp4');
  const log = path.join(temp, 'python-call.json');
  const fakePython = path.join(temp, 'python3');
  fs.writeFileSync(media, 'fixture media');
  writeFakePython(fakePython, [
    "fs.writeFileSync(process.env.CAPCUT_TEST_ARG_LOG, JSON.stringify({ args,",
    "  node: process.env.CAPCUTCTL_NODE, bin: process.env.CAPCUTCTL_BIN }));",
  ]);
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs');
  const run = spawnSync(process.execPath, [
    bin, 'cut', media, '--keep', '0', '--project', 'A-roll', '--root', temp, '--force-running', '--dry-run',
  ], { encoding: 'utf8', env: { ...process.env, CAPCUTCTL_PYTHON: fakePython, CAPCUT_TEST_ARG_LOG: log } });
  try {
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const call = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(fs.realpathSync(call.bin), fs.realpathSync(bin), 'CAPCUTCTL_BIN names this checkout');
    assert.equal(call.node, process.execPath);
    assert.deepEqual(call.args.slice(call.args.indexOf('--root'), call.args.indexOf('--root') + 2), ['--root', temp]);
    assert.ok(call.args.includes('--force-running'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('preview with no --to, and qa --project, forward the content range and the working folder to Python', async () => {
  const project = buildProject();
  const temp = path.dirname(project), stages = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-stages-'));
  const log = path.join(temp, 'env.json');
  const fakePython = path.join(temp, 'python3');
  writeFakePython(fakePython, [
    "fs.writeFileSync(process.env.CAPCUT_TEST_ARG_LOG, JSON.stringify({ args, range: process.env.CAPCUTCTL_CONTENT_RANGE_US ?? null }));",
  ]);
  // A stale snapshot in created.json must not be what Python sees.
  fs.mkdirSync(path.join(project, '.capcutctl'), { recursive: true });
  fs.writeFileSync(path.join(project, '.capcutctl', 'created.json'), JSON.stringify({ contentEnd: 5_000_000 }));
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'capcutctl.mjs');
  const env = { ...process.env, CAPCUTCTL_PYTHON: fakePython, CAPCUT_TEST_ARG_LOG: log };
  try {
    let run = spawnSync(process.execPath, [bin, 'preview', '--project', project, '--out', path.join(temp, 'p.mp4')], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    let seen = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(seen.range, '0,8000000');
    assert.ok(!seen.args.includes('--to'));
    run = spawnSync(process.execPath, [bin, 'qa', `--project=${path.basename(project)}`, `--root=${temp}`, '--times', '1'], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    seen = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.deepEqual(seen.args.slice(1), ['--times', '1', '--project', project], 'the folder, once, and no --root: Python does not know it');
    assert.equal(seen.range, '0,8000000');
    // Each picture comes from the staged copy: `qa` drew CapCut's own folder while `preview` drew the copy.
    const { stage } = startStage(project, { root: stages, repair: false });
    const name = ['--project', path.basename(project), '--root', temp];
    for (const command of [['qa', ...name, '--times', '1'], ['preview', ...name, '--out', path.join(temp, 'p.mp4')], ['xray', 'scan', 'final.mp4', ...name]]) {
      run = spawnSync(process.execPath, [bin, ...command], { encoding: 'utf8', env });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const { args } = JSON.parse(fs.readFileSync(log, 'utf8'));
      assert.equal(args[args.indexOf('--project') + 1], stage, command[0]);
      assert.ok(!args.includes('--root'), 'the tool has no --root');
    }
  } finally {
    for (const dir of [temp, stages]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an apply refreshes a stale created.contentEnd when a parked range exists, and a rerun writes nothing', () => {
  const project = buildProject();
  const file = path.join(project, '.capcutctl', 'created.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ contentEnd: 5_000_000, preserved: { start: 20_000_000, end: 30_000_000 } }));
    const op = { op: 'segment.patch', selector: { id: 'A' }, set: { volume: 0.9 } };
    applySpec(project, { version: 1, operations: [op] }, { forceRunning: true });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).contentEnd, 8_000_000);
    const again = applySpec(project, { version: 1, operations: [op] }, { forceRunning: true });
    assert.equal(again.committed, false);
  } finally {
    fs.rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test('cut forwards the profile CTA role patterns to aroll.py as one JSON env var', () => {
  const env = ctaPatternEnv();
  const patterns = JSON.parse(env.CAPCUTCTL_CTA_PATTERNS);
  assert.ok(Array.isArray(patterns) && patterns.length > 0);
  assert.ok(patterns.every(value => typeof value === 'string'));
  assert.ok(patterns.some(value => new RegExp(value, 'i').test('follow for more')));
});

test('a write and a doctor print each kind of warning once, with how often; --json has every one', async t => {
  const project = buildProject();
  // Both clips use the same face file from outside the project: the same warning four times, twice for each document.
  for (const dir of [project, path.join(project, 'Timelines', 'TIMELINE-ONE')]) {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'draft_info.json'), 'utf8'));
    for (const segment of doc.tracks[1].segments) segment.source_timerange.duration -= 100_000;
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
  }
  let out = '';
  t.after(setOutput(chunk => { out += chunk; return true; }));
  t.after(() => { process.exitCode = undefined; });
  const run = async (...args) => { out = ''; await main([...args, '--project', project]); return out; };
  const speed = issues => issues.filter(item => item.code === 'SPEED_INVARIANT');

  const spec = path.join(path.dirname(project), 'spec.json');
  fs.writeFileSync(spec, JSON.stringify({ version: 1, operations: [{ op: 'segment.patch', selector: { id: 'A' }, set: { volume: 0.5 } }] }));
  const written = JSON.parse(await run('apply', '--spec', spec, '--force-running'));
  assert.equal(written.committed, true);
  assert.deepEqual(speed(written.validation).map(item => [item.count, item.message.slice(0, 2)]), [[4, 'A:']]);
  assert.deepEqual(speed(written.postDoctor.issues), [], 'what the write said before it is not said again');
  assert.ok(written.postDoctor.warnings >= 4);

  const whole = JSON.parse(await run('apply', '--spec', spec, '--force-running', '--dry-run', '--json'));
  assert.deepEqual([speed(whole.validation).length, whole.validation.some(item => 'count' in item)], [4, false]);
  fs.writeFileSync(spec, fs.readFileSync(spec, 'utf8').replace('0.5', '0.6'));
  const { postDoctor } = JSON.parse(await run('apply', '--spec', spec, '--force-running', '--json'));
  assert.deepEqual([speed(postDoctor.issues).length, postDoctor.project, postDoctor.documents.length], [4, project, 2]);

  assert.match(await run('doctor'), /^WARN {2}SPEED_INVARIANT: A: .* \(and 3 more of this kind: --json\)$/m);
  assert.equal(speed(JSON.parse(await run('doctor', '--json')).issues).length, 4);
});

test('what a write prints says each thing once: the two live copies, their files', async t => {
  const project = buildProject(), live = 'timeline:TIMELINE-ONE';
  let out = '';
  t.after(setOutput(chunk => { out += chunk; return true; }));
  t.after(() => { process.exitCode = undefined; });
  const spec = path.join(path.dirname(project), 'spec.json');
  const write = async (operation, ...flags) => {
    fs.writeFileSync(spec, JSON.stringify({ version: 1, operations: [operation] }));
    out = '';
    await main(['apply', '--project', project, '--spec', spec, '--force-running', ...flags]);
    return JSON.parse(out);
  };
  const volume = { op: 'segment.patch', selector: { id: 'A' }, set: { volume: 0.5 } };
  const planned = await write(volume, '--dry-run');
  assert.deepEqual([planned.committed, planned.changedGroups, planned.documents, planned.changedFiles], [false, ['root', live], undefined, undefined]);
  const same = await write(volume);
  assert.deepEqual(same.changedGroups, ['root', live]);
  assert.deepEqual(same.result.map(row => [row.group, row.alsoIn]), [['root', [live]]]);
  assert.deepEqual(same.durations.map(row => [row.name, row.alsoIn]), [['root', [live]]]);
  assert.equal(same.result[0].operations[0].op, 'segment.patch', 'a reader still finds the operations in result[0]');
  assert.equal('documents' in same || 'changedFiles' in same, false);

  // Copies that say different things are both printed.
  const only = await write({ ...volume, set: { volume: 0.7 }, documents: ['root'] });
  assert.deepEqual(only.result.map(row => row.group), ['root', live]);
  assert.deepEqual(only.changedGroups, ['root']);
});

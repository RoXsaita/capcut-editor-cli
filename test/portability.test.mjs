import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  BUNDLED_ASSET_DIR, assetSearchRoots, loadPreset, preflight, presetFile, hasBinary,
} from '../src/core.mjs';
import { tilde } from '../src/health.mjs';
import { stageDirFor } from '../src/stage.mjs';
import { tmpDir } from './helpers/tmp.mjs';

/**
 * These guard the answer to "someone clones this and it works".
 *
 * Three things were only true on the machine that wrote them: the layout overlays lived in one
 * person's ~/Downloads, the SFX palette pointed into their CapCut effect cache, and ffmpeg was
 * assumed. The first failed halfway through a layout, the second killed a whole polish
 * transaction with twelve MISSING_MEDIA errors, and the third surfaced as `spawnSync ENOENT`.
 */

test('the overlays the built-in layouts need ship with the package', () => {
  for (const basename of [
    'suheilai-rect-indigo-1080x1920 (2).png',
    'suheilai-circle-white-1080x1920.png',
  ]) {
    const file = path.join(BUNDLED_ASSET_DIR, basename);
    assert.ok(fs.existsSync(file), `${basename} must be bundled, not fetched from a home directory`);
    // A truncated or placeholder file would resolve and then render nothing.
    assert.ok(fs.statSync(file).size > 10_000, `${basename} looks empty`);
  }
});

test('the bundle is searched before any home directory, and after an explicit override', () => {
  const previous = process.env.CAPCUTCTL_ASSET_DIR;
  const mine = tmpDir('capcutctl-assets-');
  try {
    process.env.CAPCUTCTL_ASSET_DIR = mine;
    const roots = assetSearchRoots(['~/Downloads/Media/Images/2026']);
    assert.equal(roots[0], path.resolve(mine), 'your own artwork wins');
    assert.equal(roots[1], path.resolve(BUNDLED_ASSET_DIR), 'then what ships with the tool');
    assert.ok(roots.indexOf(path.resolve(BUNDLED_ASSET_DIR))
      < roots.indexOf(path.join(os.homedir(), 'Downloads/Media/Images/2026')),
      'a home directory is the last resort, never a requirement');
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_ASSET_DIR;
    else process.env.CAPCUTCTL_ASSET_DIR = previous;
  }
});

test('binary discovery uses PATH directly instead of requiring an external which command', () => {
  const previous = process.env.PATH;
  const dir = tmpDir('capcutctl-path-');
  const binary = path.join(dir, 'fixture-tool');
  try {
    fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(binary, 0o755);
    process.env.PATH = dir;
    assert.equal(hasBinary('fixture-tool', { refresh: true }), true);
    assert.equal(hasBinary('missing-tool', { refresh: true }), false);
  } finally {
    process.env.PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CAPCUTCTL_PRESET_DIR overrides one preset and falls back for the rest', () => {
  const previous = process.env.CAPCUTCTL_PRESET_DIR;
  const dir = tmpDir('capcutctl-presets-');
  try {
    fs.writeFileSync(path.join(dir, 'sfx.json'), JSON.stringify({ audioTemplates: {}, transitionTemplates: {} }));
    process.env.CAPCUTCTL_PRESET_DIR = dir;
    assert.equal(presetFile('sfx'), path.join(dir, 'sfx.json'), 'the override is used when present');
    // layouts.json is NOT in the override dir, so it must still resolve to the bundled one —
    // otherwise pointing at your own SFX would silently take the layouts with it.
    assert.match(presetFile('layouts'), /presets[/\\]layouts\.json$/);
    assert.ok(loadPreset('layouts').layouts, 'the bundled layouts still load');
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_PRESET_DIR;
    else process.env.CAPCUTCTL_PRESET_DIR = previous;
  }
});

test('no preset points at a literal home directory — every path is ~/ or bundled', () => {
  for (const name of ['layouts', 'sfx', 'brands', 'signature', 'adjust']) {
    const raw = fs.readFileSync(presetFile(name), 'utf8');
    const leaked = [...raw.matchAll(/\/Users\/[A-Za-z0-9._-]+/g)].map(m => m[0]);
    assert.deepEqual([...new Set(leaked)], [], `${name}.json hardcodes a user's home directory`);
  }
});

test('preflight names every environment problem and the command that fixes it', () => {
  const report = preflight();
  const byName = new Map(report.checks.map(c => [c.name, c]));

  // The row says what the picture is for, from the preset, and names the file without its folder.
  for (const [name, file] of [
    ['picture for split screen seam bar, screen frame', 'suheilai-rect-indigo-1080x1920 (2).png'],
    ['picture for circle white ring', 'suheilai-circle-white-1080x1920.png'],
  ]) {
    assert.equal(byName.get(name)?.ok, true, 'bundled assets resolve with no setup at all');
    assert.equal(byName.get(name).detail, file);
  }
  assert.ok(!JSON.stringify(report.checks).includes(BUNDLED_ASSET_DIR), 'no row shows the folder of a picture');

  assert.ok(byName.has('ffmpeg') && byName.has('ffprobe'));
  assert.equal(byName.get('ffmpeg').ok, hasBinary('ffmpeg'));

  // Every failing check must carry a fix — a preflight that only says "no" is the ENOENT
  // problem with extra steps.
  for (const check of report.checks) {
    if (!check.ok) assert.ok(check.fix, `${check.name} reports a problem with no fix`);
  }

  // The helper that reads text is built by the check itself; where that cannot be, the row says what to install.
  const reader = byName.get('text on screen, for find, match and qa --ocr');
  if (process.platform === 'darwin' && hasBinary('swiftc')) assert.equal(reader.ok, true, reader.detail);
  if (!reader.ok) assert.match(reader.fix, /xcode-select --install/);
  assert.equal(reader.blocking, false);

  // The SFX palette is CapCut's per-machine cache, so it is reported but never blocking:
  // polish placing no sounds is a degraded edit, not a broken install.
  const sfx = report.checks.find(c => c.name === 'sfx palette');
  assert.ok(sfx, 'the palette is reported');
  if (!sfx.ok) assert.equal(report.ok, hasBinary('ffmpeg') && hasBinary('ffprobe') && report.ok);
});

test('preflight exercises the toolchain and reports writable disk capacity', () => {
  const root = tmpDir('capcutctl-preflight-');
  const calls = [];
  const binaries = new Set(['ffmpeg', 'ffprobe', 'mlx_whisper', 'python3', 'swiftc']);
  // The declared runtime, stubbed: preflight must probe whatever this resolves to, and the
  // whisper fallback import must go to that same interpreter rather than a bare `python3`.
  const interpreter = '/opt/declared/python3.12';
  const report = preflight({
    root,
    binaryCheck: name => binaries.has(name),
    pythonCheck: () => ([
      { name: 'Python runtime', ok: true, detail: 'stub', interpreter, version: '3.12.0', source: 'stub' },
      { name: 'Python runtime dependencies', ok: true, detail: 'stub', missing: [] },
    ]),
    commandRunner: (command, args) => {
      calls.push({ command, args });
      return command === 'ffprobe' ? { ok: true, stdout: '2,2\n' } : { ok: true, stdout: '' };
    },
    statfs: directory => {
      assert.equal(directory, root);
      return { bsize: 4096, bavail: 1024 * 1024 };
    },
  });
  const byName = new Map(report.checks.map(c => [c.name, c]));

  assert.equal(byName.get('ffmpeg probe')?.ok, true);
  assert.equal(byName.get('ffprobe probe')?.ok, true);
  assert.equal(byName.get('Whisper/MLX transcription')?.ok, true);
  assert.equal(byName.get('Python runtime dependencies')?.ok, true);
  assert.equal(byName.get('CapCut drafts folder write permission')?.ok, true);
  assert.equal(byName.get('free disk space')?.ok, true);
  assert.ok(calls.some(c => c.command === 'ffmpeg' && c.args.includes('lavfi')),
    'ffmpeg preflight must execute a synthetic frame probe');
  assert.ok(calls.some(c => c.command === 'ffprobe' && c.args.includes('-show_entries')),
    'ffprobe preflight must inspect a real input');
  assert.ok(calls.some(c => c.command === 'mlx_whisper' && c.args.includes('--help')),
    'MLX preflight must start the executable');
  assert.equal(byName.get('Python runtime')?.interpreter, interpreter,
    'preflight must name the interpreter cut/qa/find will spawn');
  assert.ok(calls.some(c => c.command === interpreter && c.args.includes('import whisper')),
    'fallback Whisper preflight must import the module under the resolved interpreter');
  assert.ok(!calls.some(c => c.command === 'python3'),
    'nothing may probe an ambient python3 behind the resolved interpreter');
});

test('preflight fails closed when a probe hangs or the drafts volume is full', () => {
  const root = tmpDir('capcutctl-preflight-fail-');
  const report = preflight({
    root,
    binaryCheck: () => true,
    commandRunner: command => command === 'ffmpeg'
      ? { ok: false, detail: 'timed out after 5000ms (SIGKILL)' }
      : command === 'ffprobe' ? { ok: true, stdout: '2,2\n' } : { ok: true, stdout: '' },
    statfs: () => ({ bsize: 4096, bavail: 1 }),
    writeProbe: () => ({ ok: false, detail: 'write probe failed: EACCES' }),
  });
  const byName = new Map(report.checks.map(c => [c.name, c]));

  assert.equal(report.ok, false);
  assert.equal(byName.get('ffmpeg probe')?.ok, false);
  assert.match(byName.get('ffmpeg probe')?.detail || '', /timed out/);
  assert.equal(byName.get('free disk space')?.ok, false);
  assert.equal(byName.get('CapCut drafts folder write permission')?.ok, false);
  for (const name of ['ffmpeg probe', 'free disk space', 'CapCut drafts folder write permission']) {
    assert.ok(byName.get(name)?.fix, `${name} must include a repair instruction`);
  }
});

test('preflight finds the speech program where uv puts it, also when that folder is not on the PATH', () => {
  const uv = path.join(os.homedir(), '.local', 'bin', 'mlx_whisper'), started = [];
  const report = preflight({
    root: tmpDir('capcutctl-preflight-uv-'),
    binaryCheck: name => name !== 'mlx_whisper',
    pythonCheck: () => [{ name: 'Python runtime', ok: true, detail: 'stub', interpreter: '/opt/declared/python3.12' }],
    commandRunner: command => { started.push(command); return { ok: true, stdout: command === 'ffprobe' ? '2,2\n' : '' }; },
    statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }),
  });
  assert.equal(report.checks.find(c => c.name === 'Whisper/MLX transcription')?.mlxReady, true);
  assert.ok(started.includes(uv));
});

test('preflight requires the declared Python runtime even when mlx_whisper itself is runnable', () => {
  const root = tmpDir('capcutctl-preflight-python-');
  const report = preflight({
    root,
    binaryCheck: name => name !== 'python3',
    pythonCheck: () => ([
      { name: 'Python runtime', ok: false, detail: 'no supported interpreter', fix: 'install Python 3.11+' },
      { name: 'Python runtime dependencies', ok: false, detail: 'skipped', fix: 'install Python 3.11+' },
    ]),
    commandRunner: command => command === 'ffprobe'
      ? { ok: true, stdout: '2,2\n' }
      : { ok: true, stdout: '' },
    statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }),
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.find(c => c.name === 'Python runtime')?.ok, false);
  assert.equal(report.checks.find(c => c.name === 'Whisper/MLX transcription')?.ok, false);
});

test('a machine without Whisper is ready: the row is optional and says who needs it', () => {
  const root = tmpDir('capcutctl-preflight-whisper-');
  const run = error => {
    const report = preflight({
      root,
      binaryCheck: name => !name.endsWith('mlx_whisper'),
      pythonCheck: () => [{ name: 'Python runtime', ok: true, detail: 'stub', interpreter: '/opt/declared/python3.12' }],
      commandRunner: (command, args) => (args.includes('import whisper')
        ? { ok: false, detail: `exited with status 1: Traceback (most recent call last): File "<string>", line 1, in <module> ${error}` }
        : { ok: true, stdout: command === 'ffprobe' ? '2,2\n' : '' }),
      statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }),
    });
    return { ready: report.ok, ...report.checks.find(check => check.name === 'Whisper/MLX transcription') };
  };
  const absent = run("ModuleNotFoundError: No module named 'whisper'");
  assert.deepEqual([absent.ready, absent.ok, absent.blocking], [true, false, false]);
  assert.equal(absent.detail, 'not installed (`cut` needs it; `captions` from sound has its own row above)');
  assert.match(absent.fix, /`uv tool install mlx-whisper`.*openai-whisper/);
  assert.match(run("ModuleNotFoundError: No module named 'torch'").detail, /openai-whisper: exited .* No module named 'torch'/,
    'a module that is there and does not start keeps its message');
});

test('preflight checks the pictures of the preset in use, and its text does not show the home folder', () => {
  const home = path.join(tmpDir('capcutctl-preflight-home-'), 'ann (b.c)'), presets = path.join(home, 'presets');
  const layouts = loadPreset('layouts');
  layouts.layouts.circle.overlay.asset = 'my-ring.png';
  fs.mkdirSync(path.join(home, 'drafts'), { recursive: true });
  fs.mkdirSync(presets);
  fs.writeFileSync(path.join(presets, 'layouts.json'), JSON.stringify(layouts));
  fs.mkdirSync(path.join(home, '.capcutctl'));      // more failures than the table has place for: it names the log file
  fs.writeFileSync(path.join(home, '.capcutctl', 'log.jsonl'), Array.from({ length: 9 }, (_, i) =>
    `${JSON.stringify({ at: new Date().toISOString(), cmd: 'add', kind: 'refused', code: `X${i}` })}\n`).join(''));
  const gone = path.join(home, 'drafts', 'demo');      // the project of this staged copy is gone: the report names the folder
  const stage = path.join(stageDirFor(gone, path.join(home, '.capcutctl', 'stage')), '.capcutctl');
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'stage-of.json'), JSON.stringify({ live: gone, startedAt: '2024-01-01' }));
  fs.writeFileSync(path.join(stage, '..', 'draft_info.json'), '{}');
  fs.utimesSync(path.join(stage, '..', 'draft_info.json'), 0, 0);
  const text = (HOME, ...args) => spawnSync(process.execPath, [new URL('../bin/capcutctl.mjs', import.meta.url).pathname, 'preflight', ...args],
    { encoding: 'utf8', env: { ...process.env, HOME, CAPCUTCTL_STATE_DIR: '', CAPCUTCTL_STAGE_DIR: '', CAPCUTCTL_PRESET_DIR: presets } }).stdout;
  // Without --root there is no drafts folder here, and the disk row names the home folder itself.
  const table = text(home, '--root', path.join(home, 'drafts')), bare = text(home), brief = text(`${home}/`, '--brief');
  assert.match(table, /-- {3}picture for circle white ring: my-ring\.png is not there\n +fix: /);
  assert.match(table, /CapCut drafts folder: ~\/drafts\n/);
  assert.match(table, /and 3 more in ~\/\.capcutctl\/log\.jsonl\n/);
  assert.match(bare, /free disk space: .* available at ~ \(/);
  assert.match(brief, /^Nobody has touched .* Only ~\/\.capcutctl\/stage\/demo-\w+ has its edits\. Fix: /);
  const shown = [...`${table}${bare}`.split('\n').filter(line => !/^ +fix: /.test(line)), ...brief.split('\n').map(line => line.split(' Fix: ')[0])];
  for (const line of shown) assert.ok(!line.includes(home), line);
  assert.equal(tilde(`${os.homedir()}2/x, ${os.homedir()}.`), `${os.homedir()}2/x, ~.`, 'the folder of another user is not ours');
});

test('preflight reports malformed presets instead of aborting the diagnostic', () => {
  const previous = process.env.CAPCUTCTL_PRESET_DIR;
  const presets = tmpDir('capcutctl-broken-presets-');
  const root = tmpDir('capcutctl-preflight-root-');
  try {
    fs.writeFileSync(path.join(presets, 'layouts.json'), '{broken');
    fs.writeFileSync(path.join(presets, 'sfx.json'), '{broken');
    process.env.CAPCUTCTL_PRESET_DIR = presets;
    const report = preflight({
      root,
      binaryCheck: () => true,
      commandRunner: command => command === 'ffprobe'
        ? { ok: true, stdout: '2,2\n' }
        : { ok: true, stdout: '' },
      statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }),
    });
    assert.equal(report.ok, false);
    assert.equal(report.checks.find(c => c.name === 'layouts preset')?.ok, false);
    assert.equal(report.checks.find(c => c.name === 'sfx palette')?.ok, false);
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_PRESET_DIR;
    else process.env.CAPCUTCTL_PRESET_DIR = previous;
    fs.rmSync(presets, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('polish skips sounds this machine does not have instead of writing broken references', async () => {
  // The failure this replaces: on any machine but the one the palette was harvested from,
  // `polish` wrote every reference anyway and the transaction died with
  // "Transaction failed validation with 12 error(s)" — a valid project refusing to be polished
  // because of someone else's ~/Library. Now the sounds that are missing are skipped and named.
  const previous = process.env.CAPCUTCTL_PRESET_DIR;
  const dir = tmpDir('capcutctl-absent-sfx-');
  try {
    const palette = JSON.parse(fs.readFileSync(path.join(BUNDLED_ASSET_DIR, '..', 'presets', 'sfx.json'), 'utf8'));
    for (const kind of ['audioTemplates', 'transitionTemplates']) {
      for (const template of Object.values(palette[kind] || {})) {
        if (template.path) template.path = path.join(dir, 'this-sound-is-not-here.mp3');
      }
    }
    fs.writeFileSync(path.join(dir, 'sfx.json'), JSON.stringify(palette));
    process.env.CAPCUTCTL_PRESET_DIR = dir;

    const { buildProject } = await import('./helpers/polish-project.mjs');
    const { applySpec, doctor } = await import('../src/core.mjs');
    const project = buildProject();

    const result = applySpec(project, { version: 1, operations: [{ op: 'polish' }] }, { forceRunning: true });
    const polish = (result.result || []).find(g => g.group === 'root')?.operations?.[0];

    assert.equal(polish.sfx, 0, 'nothing was placed');
    assert.ok(polish.unavailableSfx?.length, 'and the run said which sounds it could not find');

    const report = doctor(project);
    assert.equal(report.errors, 0, JSON.stringify(report.issues.slice(0, 3), null, 2));
    assert.equal(report.issues.filter(i => i.code === 'MISSING_MEDIA').length, 0,
      'no reference was written to a file that is not there');
  } finally {
    if (previous == null) delete process.env.CAPCUTCTL_PRESET_DIR;
    else process.env.CAPCUTCTL_PRESET_DIR = previous;
  }
});

test('new works on a machine with no CapCut drafts at all', async () => {
  // A fresh install has no draft to copy the document SHAPE from. The bundled skeleton is that
  // shape, harvested from a real draft and stripped of its identity, media and segments.
  const { createProject } = await import('../src/create.mjs');
  const { readJson } = await import('../src/core.mjs');

  const root = tmpDir('capcutctl-empty-root-');
  const media = path.join(root, 'face.mp4');
  fs.writeFileSync(media, 'face-bytes');

  const options = { root, forceRunning: true, media, scenes: '0:4,4:8', width: 1440, height: 2560, duration: 30 };
  const planned = createProject('fresh', { ...options, dryRun: true });
  assert.deepEqual([planned.blank, planned.carriedOver], [true, 'none: no draft called "Preset 3" here, so it starts from an empty timeline']);
  assert.equal(createProject('asked', { ...options, blank: true }).carriedOver, 'none (--blank)');
  const created = createProject('fresh', options);
  assert.equal(created.carriedOver, planned.carriedOver);
  // `cut --project` makes one line of these, and a reader finds no null that nobody explains.
  assert.deepEqual([planned.scenes, created.scenes].map(scenes => scenes.at(-1).end), [8, 8]);
  assert.deepEqual([created.canvas.width, created.canvas.height, created.fps], [1080, 1920, 30]);
  assert.equal(created.registered, false);
  assert.match(created.note, /open CapCut once/);
  assert.equal(readJson(path.join(created.project, '.capcutctl', 'created.json')).preserved, null);

  const doc = readJson(path.join(created.project, 'draft_info.json'));
  const content = doc.tracks.filter(t => t.type === 'video' && (t.segments || []).length);
  assert.equal(content.length, 1, 'the scenes landed on exactly one track');
  assert.equal(content[0].segments.length, 2);
  assert.equal(doc.tracks[0].flag, 0, 'the main/cover track is still track 0');
  assert.equal(doc.tracks[0].segments.length, 0, 'and it stays empty');

  // addScenes pushes its own 'content' track, so keeping the skeleton's shell too used to leave
  // a stray empty lane sitting above the real one in CapCut.
  const empties = doc.tracks.filter(t => t.type === 'video' && t.flag === 2 && !(t.segments || []).length);
  assert.deepEqual(empties, [], 'no stray empty overlay lane');
});

test('add works on a fresh new --blank project, modelled on the bundled skeleton', async () => {
  // A blank project has no video segment to clone, so the first `add` died NO_TEMPLATE, and
  // the material fell back to a two-key stub CapCut does not recognise as media.
  const { createProject } = await import('../src/create.mjs');
  const { applySpec, readJson, validateDocument } = await import('../src/core.mjs');

  const root = tmpDir('capcutctl-blank-add-');
  const created = createProject('fresh', { root, blank: true, forceRunning: true });
  const still = path.join(root, 'card.png');
  fs.writeFileSync(still, 'png-bytes');
  applySpec(created.project, { version: 1, name: 'add', operations: [{
    op: 'clip.add', media: still, at: 0, duration: 3, track: 'content', volume: 0,
    width: 1080, height: 1920, mediaDuration: 10_800_000_000,
  }] }, { forceRunning: true });

  const skeleton = loadPreset('blank-draft').videoMaterialTemplate;
  const doc = readJson(path.join(created.project, 'draft_info.json'));
  assert.equal(doc.tracks[0].segments.length, 0, 'the main/cover track stays empty');
  const placed = doc.tracks.filter(t => (t.segments || []).length);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].flag, 2, 'the clip landed on an overlay track');
  assert.equal(placed[0].segments.length, 1);
  const material = doc.materials.videos.find(m => m.id === placed[0].segments[0].material_id);
  assert.equal(material.width, 1080);
  assert.equal(material.height, 1920);
  // Everything but what neutralVideoMaterial deliberately strips (origin, beauty, matting).
  const stripped = /^(capcutctl_|derived_from_|beauty_)|^(original_path|source_path|source_take_id|matting|video_algorithm|stable)$/;
  for (const key of Object.keys(skeleton).filter(k => !stripped.test(k))) {
    assert.ok(key in material, `material keeps the skeleton key ${key}`);
  }
  assert.deepEqual(validateDocument(doc, { checkFiles: false, projectDir: created.project }), []);
});

test('the bundled draft skeleton carries no trace of the project it was harvested from', () => {
  const raw = fs.readFileSync(presetFile('blank-draft'), 'utf8');
  assert.equal(raw.match(/\/Users\//g), null, 'no home directory');
  const skeleton = JSON.parse(raw);
  assert.equal(skeleton.name, '');
  assert.equal(skeleton.path, '');
  assert.equal(skeleton.duration, 0);
  for (const [bucket, value] of Object.entries(skeleton.materials)) {
    if (Array.isArray(value)) assert.equal(value.length, 0, `materials.${bucket} must be empty`);
  }
  for (const track of skeleton.tracks) {
    assert.equal(track.segments.length, 0, 'track shells carry no segments');
  }
  // The two templates new scenes are modelled on must survive the stripping.
  assert.ok(skeleton.segmentTemplate && skeleton.videoMaterialTemplate);
  assert.equal(skeleton.videoMaterialTemplate.path, '');
});

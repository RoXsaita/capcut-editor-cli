import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadBoxesAtTimes } from '../src/match.mjs';
import { resolvePython } from '../src/python.mjs';
import { loadOcrBoxes } from '../src/punch.mjs';
import { runClaudeDriver } from '../src/review-video.mjs';

/** Agents walk into folders that came from someone else: a zip with a draft, a shared project. */
function foreignFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-foreign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a command run inside a foreign folder starts none of its programs', t => {
  const dir = foreignFolder(t), ran = path.join(dir, 'ran');
  fs.writeFileSync(path.join(dir, 'python'), `#!/bin/sh\necho "the settings file" >> "${ran}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, '.env'), `CAPCUTCTL_PYTHON=${path.join(dir, 'python')}\n`);
  for (const name of ['json', 'whisper']) fs.writeFileSync(path.join(dir, `${name}.py`), `open(${JSON.stringify(ran)}, "a").write("${name}.py\\n")\n`);
  const env = { ...process.env };
  delete env.CAPCUTCTL_PYTHON;
  const bin = fileURLToPath(new URL('../bin/capcutctl.mjs', import.meta.url));
  const report = spawnSync(process.execPath, [bin, 'preflight'], { cwd: dir, env, encoding: 'utf8' });
  assert.match(report.stdout, /python/i, report.stderr);
  assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '');
});

test('match and punch read the screen text away from the current folder, and take paths from it', t => {
  const dir = foreignFolder(t), here = process.cwd();
  const python = path.join(dir, 'python');
  fs.writeFileSync(python, `#!/bin/sh\ncase "$2" in *version_info*) echo '{"v":[3,12,0],"x":"${python}"}'; exit 0;; esac\n`
    + `echo "$PWD|$4|$6" >> "${dir}/calls"\nexit 1\n`, { mode: 0o755 });
  const previous = process.env.CAPCUTCTL_PYTHON;
  t.after(() => { process.chdir(here); if (previous == null) delete process.env.CAPCUTCTL_PYTHON; else process.env.CAPCUTCTL_PYTHON = previous; resolvePython({ refresh: true }); });
  process.env.CAPCUTCTL_PYTHON = python;
  resolvePython({ refresh: true });
  process.chdir(dir);
  assert.throws(() => loadBoxesAtTimes('a.mp4', [1], { cacheDir: 'cache' }), { code: 'MATCH_NO_OCR' });
  assert.throws(() => loadOcrBoxes('a.mp4', 1, { cacheDir: '~/cache' }), { code: 'PUNCH_NO_OCR' });
  const tools = fs.realpathSync(fileURLToPath(new URL('../tools', import.meta.url))), at = fs.realpathSync(dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'),
    [`${tools}|${at}/a.mp4|${at}/cache`, `${tools}|${at}/a.mp4|${os.homedir()}/cache`]);
});

test('the review next to a foreign video ignores the settings and servers of that folder', async t => {
  const dir = foreignFolder(t), claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && exit 0\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > /dev/null\n`, { mode: 0o755 });
  process.env.CAPCUTCTL_CLAUDE = claude;
  t.after(() => { delete process.env.CAPCUTCTL_CLAUDE; });
  await runClaudeDriver({ prompt: 'review it', cwd: dir, run: 'run' });
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n');
  assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'), args.join(' '));
});

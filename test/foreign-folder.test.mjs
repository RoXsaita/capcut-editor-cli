import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('the review next to a foreign video ignores the settings and servers of that folder', async t => {
  const dir = foreignFolder(t), claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && exit 0\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > /dev/null\n`, { mode: 0o755 });
  process.env.CAPCUTCTL_CLAUDE = claude;
  t.after(() => { delete process.env.CAPCUTCTL_CLAUDE; });
  await runClaudeDriver({ prompt: 'review it', cwd: dir, run: 'run' });
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n');
  assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'), args.join(' '));
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('the local gate fails when a tool exits unsuccessfully despite reassuring output', t => {
  const beside = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-gates-'));
  t.after(() => fs.rmSync(beside, { recursive: true, force: true }));
  const root = path.join(beside, 'capcut-editor-cli');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(new URL('../scripts/check.sh', import.meta.url), path.join(root, 'scripts/check.sh'));
  fs.mkdirSync(path.join(root, '.venv'));
  fs.writeFileSync(path.join(root, '.gitignore'), '.venv/\n');
  for (const name of ['dependency.sh', 'tracked.sh']) fs.writeFileSync(path.join(root, '.venv', name), '#!/bin/sh\n');
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  assert.equal(spawnSync('git', ['-C', root, 'add', '-f', '.venv/tracked.sh']).status, 0);
  const shim = (name, body) => fs.writeFileSync(path.join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim('npm', 'printf "# pass 1\\n# fail 0\\n# skipped 0\\n"');
  shim('node', 'command -v python');
  shim('python', `case "$1" in
    tools/aroll.py) echo "all passed"; exit "$AROLL_STATUS";;
    ../capcut-skills/scripts/validate.py|*"/other half/scripts/validate.py") [ "$CAPCUTCTL_CLI" = "$PWD" ] && exit "$SKILLS_STATUS"; exit 9;;
    */validate.py) exit 9;;
  esac`);
  shim('vulture', 'exit "${VULTURE_STATUS:-0}"');
  shim('ruff', 'exit 0');
  shim('shellcheck', 'printf "%s\\n" "$@" > "$SHELLCHECK_LOG"; exit "${SHELLCHECK_STATUS:-0}"');
  shim('uname', 'echo Linux');
  // Beside the CLI: the agent instructions, the other half of a pair, and a folder `skills` of somebody else.
  for (const name of ['capcut-skills', 'other half', 'skills']) {
    fs.mkdirSync(path.join(beside, name, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(beside, name, 'scripts/validate.py'), '');
    if (name !== 'skills') fs.mkdirSync(path.join(beside, name, 'capcut-cli'));
    if (name !== 'skills') fs.writeFileSync(path.join(beside, name, 'capcut-cli/SKILL.md'), '');
  }
  const good = [{}, { CAPCUT_SKILLS: path.join(beside, 'other half') }];
  const bad = [{ AROLL_STATUS: '9' }, { VULTURE_STATUS: '9' }, { SHELLCHECK_STATUS: '9' }, { SKILLS_STATUS: '9' }];
  const without = { NO_CLONE: '1' };                           // only the folder of somebody else is left
  for (const env of [...good, ...bad, without]) {
    if (env === without) fs.renameSync(path.join(beside, 'capcut-skills'), path.join(beside, 'away'));
    const run = spawnSync('/bin/bash', [path.join(root, 'scripts/check.sh'), '--strict'], {
      env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, AROLL_STATUS: '0', VULTURE_STATUS: '0',
        SHELLCHECK_STATUS: '0', SHELLCHECK_LOG: path.join(root, 'shellcheck.log'),
        SKILLS_STATUS: '0', CAPCUT_SKILLS: '', ...env },
      encoding: 'utf8',
    });
    assert.equal(run.status, good.includes(env) ? 0 : 1, run.stdout + run.stderr);
    assert.deepEqual(fs.readFileSync(path.join(root, 'shellcheck.log'), 'utf8').trim().split('\n').sort(),
      ['.venv/tracked.sh', 'scripts/check.sh']);
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Code that nothing uses must not come back unseen. vulture looks at tools/ (see pyproject.toml).
 * For JavaScript a count of words is enough: a name that occurs only where it is declared has no
 * user. The count misses some dead code (a common word, two functions that call each other), but
 * what it reports is dead.
 */
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Exports of src/ that need no user here: scripts next to a video project import them, from these files. */
const KEEP = Object.entries({
  core: 'applySpec commitProjectFiles contentEndUs createSnapshot ledgerContentEndUs loadProject loadWorkingDoc principalEndUs '
    + 'resolveMediaPath resolveProject stableJson uuid',
  diff: 'summarizeDoc', ending: 'captureLastFrame endingInput planEnding', gate: 'endingCard speechGates voiceEnvelope',
  mograph: 'launch loadPlaywright renderFrames renderMograph',        // renderFrames is for tests, like setOutput
  cli: 'setOutput', music: 'generateLyria', profile: 'loadProfile', rulebook: 'forbiddenHits loadRulebook', stage: 'rewritePaths',
}).flatMap(([file, names]) => names.split(' ').map(name => `src/${file}.mjs: ${name}`));

const files = ['.github', 'bin', 'examples', 'mograph', 'scripts', 'src', 'test']
  .flatMap(dir => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map(name => path.join(dir, name)))
  .filter(file => /\.(mjs|cjs|js)$/.test(file) && !file.includes('node_modules'))
  .map(file => {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8')
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/(^|\s)\/\/.*$/gm, '$1');       // comments are not a use
    const count = new Map();
    for (const [word] of code.replace(/ from '.*?'/g, '').matchAll(/[\w$]+/g)) count.set(word, (count.get(word) || 0) + 1);
    return { file, code, count };
  });
const DECLARED = /^(export )?(?:async )?(?:function\*?|class|const|let) ([\w$]+)/gm;

test('every top-level name has a user, in its own file or in one that imports it', () => {
  const unused = [], exported = new Set();
  for (const { file, code, count } of files) {
    const inSrc = file.startsWith('src');
    // A test is no user of src/: code that only a test calls does nothing for the tool.
    const named = new RegExp(`['"/]${path.basename(file).replaceAll('.', '\\.')}`);      // './a.mjs', or a join that ends in 'a.mjs'
    const importers = files.filter(f => f.file !== file && !(inSrc && f.file.startsWith('test')) && named.test(f.code));
    for (const [, isExport, name] of code.matchAll(DECLARED)) {
      const id = `${file}: ${name}`;
      if (inSrc && isExport) exported.add(id);
      if (count.get(name) > 1 || KEEP.includes(id) || (isExport && importers.some(f => f.count.has(name)))) continue;
      unused.push(id);
    }
  }
  assert.deepEqual(unused, [], 'delete these, or add a name to KEEP when code outside this repository needs it');
  assert.deepEqual(KEEP.filter(id => !exported.has(id)), [], 'scripts outside this repository import these names from these files');
});

test('every imported name is used', () => {
  const unused = files.flatMap(({ file, code, count }) => [...code.matchAll(/^import ([^'"]+) from /gm)]
    .flatMap(([, names]) => names.replace(/[{}]|[\w$]+ as |\* as /g, ' ').split(/[\s,]+/))
    .filter(name => name && count.get(name) < 2).map(name => `${file}: ${name}`));
  assert.deepEqual(unused, []);
});

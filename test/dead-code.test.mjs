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

/** Exports of src/ that need no user here: scripts next to a video project import them; the last row is for tests. */
const KEEP = `
  applySpec captureLastFrame commitProjectFiles contentEndUs createSnapshot endingCard endingInput forbiddenHits
  generateLyria launch ledgerContentEndUs loadPlaywright loadProfile loadProject loadRulebook loadWorkingDoc
  planEnding principalEndUs renderMograph resolveMediaPath resolveProject rewritePaths speechGates stableJson
  summarizeDoc uuid voiceEnvelope
  renderFrames setOutput
`.trim().split(/\s+/);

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
    const importers = files.filter(f => f.file !== file && !(inSrc && f.file.startsWith('test'))
      && f.code.includes(`/${path.basename(file)}`));
    for (const [, isExport, name] of code.matchAll(DECLARED)) {
      if (inSrc && isExport) exported.add(name);
      if (count.get(name) > 1 || (inSrc && KEEP.includes(name)) || (isExport && importers.some(f => f.count.has(name)))) continue;
      unused.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(unused, [], 'delete these, or add a name to KEEP when code outside this repository needs it');
  assert.deepEqual(KEEP.filter(name => !exported.has(name)), [], 'scripts outside this repository import these names');
});

test('every imported name is used', () => {
  const unused = files.flatMap(({ file, code, count }) => [...code.matchAll(/^import ([^'"]+) from /gm)]
    .flatMap(([, names]) => names.replace(/[{}]|[\w$]+ as |\* as /g, ' ').split(/[\s,]+/))
    .filter(name => name && count.get(name) < 2).map(name => `${file}: ${name}`));
  assert.deepEqual(unused, []);
});

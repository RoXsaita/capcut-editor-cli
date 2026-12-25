import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildProject } from './helpers/polish-project.mjs';
import { applySpec, hasBinary, loadProject, validateDocument } from '../src/core.mjs';
import { main, setOutput } from '../src/cli.mjs';
import { opCaptions, captionDisplayText } from '../src/captions.mjs';
import { captionStyleKey, captionStyleDrift } from '../src/house-rules.mjs';
import { captionLayers } from '../src/gate.mjs';
import { runCaptions } from '../src/captions-run.mjs';
import { resolvePython } from '../src/python.mjs';

const cues = [
  {id: 1, start: 0, end: .5, text: 'خليت', position: 20},
  {id: 2, start: .4, end: 1, text: 'الـ CV', position: 50},
];
const operation = (extra = {}) => ({op: 'captions', name: 'suheil', cues, ...extra});
function fixture(fn) {
  const project = buildProject();
  try { return fn(project); } finally { fs.rmSync(path.dirname(project), {recursive:true, force:true}); }
}
const captionTrack = doc => doc.tracks.find(t => t.name === 'captions:suheil');

test('caption operation inserts editable ordinary text, not baked media or paid recognition', () => fixture(project => {
  const before = loadProject(project).groups[0].doc;
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  const doc = loadProject(project).groups[0].doc, track = captionTrack(doc);
  assert.equal(track.type, 'text'); assert.equal(track.segments.length, 2);
  assert.deepEqual(doc.tracks.slice(0, 2), before.tracks);
  assert.deepEqual(doc.materials.videos, before.materials.videos);
  assert.deepEqual(doc.materials.audios, before.materials.audios);
  assert.deepEqual(doc.tracks[0].segments, []);
  assert.deepEqual(doc.materials.texts.map(m => JSON.parse(m.content).text), ['خليت', 'الـ CV']);
  for (const m of doc.materials.texts) {
    assert.equal(m.type, 'text'); assert.equal(m.recognize_task_id, '');
    assert.equal(m.has_shadow, false); assert.equal(m.background_style, 0);
    const style = JSON.parse(m.content).styles[0];
    assert.deepEqual(style.fill.content.solid.color, [1,1,1]);
    assert.equal(style.strokes.length, 1);
    assert.deepEqual(style.strokes[0].content.solid.color, [0,0,0]);
    assert.ok(fs.existsSync(style.font.path));
    assert.ok(style.font.path.startsWith(project + path.sep));
  }
  // English words take the Arabic style exactly: one font, size, colour and stroke.
  assert.deepEqual(doc.materials.texts.map(m => m.font_name), ['Changa ExtraBold', 'Changa ExtraBold']);
  assert.equal(new Set(doc.materials.texts.map(captionStyleKey)).size, 1);
  assert.deepEqual(captionStyleDrift(doc).off, []);
  assert.deepEqual(validateDocument(doc, {checkFiles:true}).filter(x=>x.level==='error'), []);
}));

test('caption windows never overlap and positions use bottom-percent, not top-percent', () => fixture(project => {
  applySpec(project, {version:1,operations:[operation()]}, {forceRunning:true});
  const ss = captionTrack(loadProject(project).groups[0].doc).segments;
  assert.equal(ss[0].target_timerange.start, 0);
  assert.equal(ss[0].target_timerange.duration, 399000);
  assert.equal(ss[1].target_timerange.start, 400000);
  assert.equal(ss[0].clip.transform.y, -.6);
  assert.equal(ss[1].clip.transform.y, 0);
}));

test('caption transaction uses identical IDs in root/timeline and synchronizes mirrors', () => fixture(project => {
  applySpec(project, {version:1,operations:[operation()]}, {forceRunning:true});
  const {groups} = loadProject(project);
  assert.deepEqual(groups[0].doc, groups[1].doc);
  for (const g of groups) for (const file of g.mirrors) assert.deepEqual(JSON.parse(fs.readFileSync(file)),g.doc);
}));

test('identical untouched import is a no-op; changed inputs cannot overwrite editable text', () => fixture(project => {
  const spec = {version:1,operations:[operation()]};
  applySpec(project,spec,{forceRunning:true});
  const before = fs.readFileSync(path.join(project,'draft_info.json'),'utf8');
  applySpec(project,spec,{forceRunning:true});
  assert.equal(fs.readFileSync(path.join(project,'draft_info.json'),'utf8'),before);
  assert.throws(()=>applySpec(project,{version:1,operations:[operation({cues:[{...cues[0],text:'تغيير'}]})]}, {forceRunning:true}), /CAPTION_CONFLICT/);
  assert.equal(fs.readFileSync(path.join(project,'draft_info.json'),'utf8'),before);
}));

test('manual text or transform edits refuse regeneration', () => fixture(project => {
  applySpec(project,{version:1,operations:[operation()]},{forceRunning:true});
  const d = loadProject(project).groups[0].doc;
  const id = captionTrack(d).segments[0].id;
  applySpec(project,{version:1,operations:[{op:'segment.patch',selector:{id},set:{clip:{transform:{y:.2}}}}]}, {forceRunning:true});
  assert.throws(()=>applySpec(project,{version:1,operations:[operation()]},{forceRunning:true}), /CAPTION_CONFLICT/);
}));

for (const [label, invalid] of [
  ['negative time', [{...cues[0],start:-1}]],
  ['nonfinite time', [{...cues[0],end:NaN}]],
  ['reversed range', [{...cues[0],end:0}]],
  ['unsorted starts', [cues[1],cues[0]]],
  ['duplicate starts', [cues[0],{...cues[1],start:0}]],
  ['duplicate ids', [cues[0],{...cues[1],id:1}]],
  ['overlong cue', [{...cues[0],text:'one two three'}]],
  ['out of video', [{...cues[0],end:30}]],
  ['empty cues', []],
]) test(`caption input refuses ${label} before project mutation`, () => fixture(project => {
  const before = fs.readFileSync(path.join(project,'draft_info.json'),'utf8');
  // A NaN is now refused by applySpec's finite-number backstop (BAD_NUMBER) before the
  // caption validator sees it; either way nothing is written.
  assert.throws(()=>applySpec(project,{version:1,operations:[operation({cues:invalid})]},{forceRunning:true}),/CAPTION_|not a number/);
  assert.equal(fs.readFileSync(path.join(project,'draft_info.json'),'utf8'),before);
}));

test('caption input names every bad cue at once, with its own text', () => fixture(project => {
  const bad = [{...cues[0],text:'one two three'}, {...cues[1],start:-1}];
  assert.throws(()=>applySpec(project,{version:1,operations:[operation({cues:bad})]},{forceRunning:true}),
    error => error.code === 'CAPTION_TEXT' && /^CAPTION_TEXT: 2 faults/.test(error.message)
      && /"one two three"/.test(error.message) && error.message.includes(`"${cues[1].text}": -1 to`));
}));

test('caption scope cannot extend into an unrelated longer audio tail', () => fixture(project => {
  const doc=loadProject(project).groups[0].doc;
  doc.tracks.push({type:'audio',segments:[{target_timerange:{start:0,duration:30000000}}]});
  assert.throws(()=>opCaptions(doc,operation({cues:[{id:1,start:9,end:10,text:'late'}]})),/CAPTION_TIMING/);
}));

test('native display normalization keeps logical Arabic and hamza, with Staging digits', () => {
  assert.equal(captionDisplayText('أَإِؤُئ 50% الـ CV'), 'أإؤئ ٥٠٪ الـ CV');
});

test('CLI accepts its own generated report as a cue import', async () => {
  const project=buildProject(),dir=path.dirname(project),input=path.join(dir,'report.json');
  fs.writeFileSync(input,JSON.stringify({bundle:{version:1,cues}}));
  let output=''; const restore=setOutput(v=>{output+=v;return true;});
  try {await main(['captions','--project',project,'--cues',input,'--dry-run']);assert.equal(JSON.parse(output).dryRun,true);}
  finally {restore();fs.rmSync(dir,{recursive:true,force:true});}
});

test('a caption write prints the text and keeps the cues in a file, where a word can be corrected', async () => {
  const project = buildProject(), dir = path.dirname(project), input = path.join(dir, 'cues.json');
  fs.writeFileSync(input, JSON.stringify({ version: 1, cues }));
  let out = ''; const restore = setOutput(v => { out += v; return true; });
  const run = async (...args) => { out = ''; await main(['captions', '--project', project, '--force-running', ...args]); return JSON.parse(out); };
  try {
    const { captions, bundle } = await run('--cues', input);
    assert.deepEqual([captions.count, captions.text, bundle.cues], [2, 'خليت الـ CV', undefined]);
    assert.match(captions.toCorrectAWord, /^change its "text" under "cues" in that file, then: capcutctl captions --replace --cues .+ --project /);
    fs.writeFileSync(captions.file, fs.readFileSync(captions.file, 'utf8').replace('خليت', 'خلّصت'));
    assert.equal((await run('--replace', '--cues', captions.file)).captions.text, 'خلّصت الـ CV');
    const doc = loadProject(project).groups[0].doc;
    assert.match(JSON.stringify(doc.materials.texts.find(m => m.id === captionTrack(doc).segments[0].material_id).content), /خل/);
  } finally { restore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

/** A project with four words, its caption file, and what a person can do with both. */
async function corrected(fn, args = []) {
  const project = buildProject(), dir = path.dirname(project), input = path.join(dir, 'cues.json');
  fs.writeFileSync(input, JSON.stringify({ version: 1, warnings: ['the typo pass failed'],
    cues: [['w1', .5, .9, 'one'], ['w2', 1.2, 1.5, '50%'], ['w3', 1.6, 2, 'three'], ['w4', 2, 2.4, 'four']]
      .map(([id, start, end, text]) => ({ id, start, end, text, words: [{ text, start, end }] })) }));
  let out = ''; const restore = setOutput(v => { out += v; return true; });
  const run = async (command, ...rest) => { out = ''; await main([command, '--project', project, '--force-running', ...rest]); return JSON.parse(out); };
  try {
    const { file } = (await run('captions', '--cues', input, ...args)).captions;
    await fn({ project, file, run,
      inFile: edit => { const value = JSON.parse(fs.readFileSync(file, 'utf8')); edit(value); fs.writeFileSync(file, JSON.stringify(value)); },
      inCapcut: edit => { for (const { doc, mirrors } of loadProject(project).groups) { edit(doc, doc.tracks.at(-1).segments); for (const mirror of mirrors) fs.writeFileSync(mirror, JSON.stringify(doc)); } },
      correct: () => run('captions', '--replace', '--cues', file),
      words: () => { const { doc } = loadProject(project).groups[0], texts = new Map(doc.materials.texts.map(m => [m.id, JSON.parse(m.content).text]));
        return doc.tracks.filter(t => t.type === 'text').flatMap(t => t.segments).map(({ material_id, target_timerange: { start, duration }, clip }) =>
          [texts.get(material_id), start / 1e6, (start + duration) / 1e6, Math.round(50 + 50 * clip.transform.y)]); },
    });
  } finally { restore(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const wordsOf = (doc, segment) => doc.materials.texts.find(m => m.id === segment.material_id);

test('a corrected word goes where its caption is now, in the language and on the track of the first run', () => corrected(async ({ project, run, inFile, inCapcut, correct, words }) => {
  await run('ripple', '--from', '0', '--to', '0.4');
  inCapcut((doc, clips) => { clips[2].clip.transform.y = .3; clips[3].target_timerange.duration = 6e5; });
  inFile(({ cues }) => { cues[0].text = 'won'; });
  assert.equal((await correct()).warnings, undefined, 'a warning belongs to the run that gave it');
  assert.deepEqual(words(), [['won', .1, .5, 27], ['50%', .8, 1.1, 27], ['three', 1.2, 1.599, 65], ['four', 1.6, 2.2, 27]]);
  assert.equal(loadProject(project).groups[0].doc.tracks.at(-1).name, 'captions:hook');
  // A time and a place that are changed in the file count too, from where the word is now.
  inFile(({ cues }) => { assert.equal(cues[3].words, undefined, 'the times of the first run are old'); Object.assign(cues[3], { start: 1.75, position: 40 }); });
  await correct();
  assert.deepEqual(words().slice(2), [['three', 1.2, 1.599, 65], ['four', 1.75, 2.2, 40]]);
}, ['--lang', 'en', '--name', 'hook']));

test('words that are joined or divided in the file, and words that are changed or added in CapCut, all stay', () => corrected(async ({ run, inFile, inCapcut, correct, words }) => {
  await run('ripple', '--from', '1', '--to', '1.1');   // between the two words that get joined
  inCapcut((doc, clips) => {
    wordsOf(doc, clips[2]).content = wordsOf(doc, clips[2]).content.replace('three', 'tree');
    const added = structuredClone(clips[3]), text = structuredClone(wordsOf(doc, clips[3]));
    Object.assign(added, { id: 'BY-HAND', material_id: 'BY-HAND-TEXT', target_timerange: { start: 3e6, duration: 4e5 } });
    Object.assign(text, { id: 'BY-HAND-TEXT', content: text.content.replace('four', 'five') });
    clips.push(added); doc.materials.texts.push(text);
  });
  inFile(value => {
    const [one, two, three, four] = value.cues;
    value.cues = [{ ...one, text: 'one two', end: two.end }, three, { ...four, text: 'fo', end: 2.2 }, { id: 'new', start: 2.2, end: four.end, text: 'ur' }];
  });
  await correct();
  const after = [['one two', .5, 1.4, 27], ['tree', 1.5, 1.899, 27], ['fo', 1.9, 2.099, 27], ['ur', 2.1, 2.3, 27], ['five', 3, 3.4, 27]];
  assert.deepEqual(words(), after);
  await correct();
  assert.deepEqual(words(), after, 'the file knows them all now');
}));

test('a corrected word goes where its caption is after the wait for an export, not where it was before', () => corrected(async ({ project, file, words }) => {
  let looks = 0;
  const processProbe = () => {
    if (!looks++) applySpec(project, { version: 1, operations: [{ op: 'timeline.ripple', from: 0, to: .4 }] }, { forceRunning: true });
    return { running: false, verified: true, pids: [] };
  };
  await runCaptions(project, { cues: file, replace: true }, { processProbe });
  assert.deepEqual(words().map(w => w[1]), [.1, .8, 1.2, 1.6]);
}));

/** Refused before a write: the draft and the file stay as they are. */
async function refused(L, code, message) {
  const both = () => [fs.readFileSync(path.join(L.project, 'draft_info.json'), 'utf8'), fs.readFileSync(L.file, 'utf8')], before = both();
  await assert.rejects(L.correct(), error => { assert.deepEqual([error.code, error.exitCode], [code, 2], error.message); assert.match(error.message, message); return true; });
  assert.deepEqual(both(), before);
}

test('a word whose caption is gone is refused before a write, with the way out', () => corrected(async L => {
  const { project, inFile, inCapcut, correct, words } = L;
  inCapcut((doc, clips) => { clips.splice(1, 1); });
  inFile(({ cues }) => { cues[0].text = 'won'; });
  await refused(L, 'CAPTION_CLIP_GONE', /: 1 of 4 words .* "50%" \(w2, 1\.2 s\)\. .*Delete them from "cues"/);
  inFile(({ cues }) => { cues.splice(1, 1); });
  await correct();
  assert.deepEqual(words().map(w => w[0]), ['won', 'three', 'four']);

  // Written again by something else: the same words are found by their text, another word is not.
  const again = text => applySpec(project, { version: 1, operations: [operation({ replace: true, language: 'ar',
    cues: [text, 'three', 'four'].map((word, i) => ({ id: i, start: 3 + i, end: 3.5 + i, text: word })) })] }, { forceRunning: true });
  again('won');
  await correct();
  assert.deepEqual(words().map(w => w[1]), [3, 4, 5]);
  again('one');
  await refused(L, 'CAPTION_CLIP_GONE', /"won" \(w1, 3 s\)/);

  inCapcut((doc, clips) => { clips.length = 0; });
  await refused(L, 'CAPTION_CLIP_GONE', /no caption on the timeline any more\. .*without --cues/);
}));

test('after `restore` a corrected word goes where its caption is now, as the refusal says', () => corrected(async L => {
  const { project, run, inFile, correct, words } = L;
  const { snapshot } = await run('ripple', '--from', '0', '--to', '0.4');
  inFile(({ cues }) => { cues[2].text = 'tree'; });
  await correct();
  await main(['restore', '--project', project, '--snapshot', snapshot, '--force-running']);
  inFile(({ cues }) => { cues[3].text = 'for'; });
  await refused(L, 'CAPTION_CLIP_GONE', /^(?!.*"written").*"tree" \(w3, 1\.2 s\)/);
  inFile(value => { value.cues = value.cues.filter(c => c.text !== 'tree'); });
  await correct();
  assert.deepEqual(words().map(w => w.slice(0, 2)), [['one', .5], ['50%', 1.2], ['three', 1.6], ['for', 2]]);
  inFile(({ cues }) => { cues[2].text = 'tree'; });
  await correct();
  assert.deepEqual(words()[2], ['tree', 1.6, 1.999, 27]);
}, ['--lang', 'en']));

test('of two captions with the same text the wrong one is never corrected', () => corrected(async L => {
  const { project, inFile, correct, words } = L;
  inFile(({ cues }) => { cues[2].text = cues[3].text = 'no'; });
  await correct();
  inFile(({ cues }) => { cues.splice(2, 1); });
  const { snapshot } = await correct();
  await main(['restore', '--project', project, '--snapshot', snapshot, '--force-running']);
  for (const change of [{ text: 'yes' }, { position: 40 }, { start: 2.1 }, { end: 2.2 }]) {
    let was;
    inFile(({ cues }) => { was = { ...cues[2] }; Object.assign(cues[2], change); });
    await refused(L, 'CAPTION_CLIP_GONE', /: 1 of 3 words .*"(yes|no)" \(w4, 2(\.1)? s\)/);
    inFile(({ cues }) => { cues[2] = was; });
  }
  // With nothing changed on that word both stay as they are, and another word can be corrected.
  inFile(({ cues }) => { cues[0].text = 'won'; });
  await correct();
  assert.deepEqual(words().map(w => w.slice(0, 2)), [['won', .5], ['50%', 1.2], ['no', 1.6], ['no', 2]]);

  // The other way round: two in the file, and one on the timeline.
  applySpec(project, { version: 1, operations: [operation({ replace: true, language: 'en',
    cues: ['won', '50%', 'no'].map((text, id) => ({ id, start: 3 + id, end: 3.5 + id, text })) })] }, { forceRunning: true });
  inFile(({ cues }) => { cues[3].text = 'yes'; });
  await refused(L, 'CAPTION_CLIP_GONE', /: 1 of 4 words .*"yes"/);
}, ['--lang', 'en']));

test('a word that was split is corrected as a whole, and a caption that somebody made beside a word stays', () => corrected(async ({ run, file, inFile, inCapcut, correct, words }) => {
  await run('split', '--segments', JSON.parse(fs.readFileSync(file, 'utf8')).written.clips[2].clip, '--at', '1.8');
  assert.deepEqual(words().slice(2, 4), [['three', 1.6, 1.8, 27], ['three', 1.8, 1.999, 27]]);
  inCapcut((doc, clips) => {
    const [one, half, , , four] = clips, add = (id, clip, start, duration, content) => {
      const text = { ...structuredClone(wordsOf(doc, clip)), id: `${id}-TEXT` };
      if (content) text.content = text.content.replace(...content);
      doc.materials.texts.push(text);
      clips.push({ ...structuredClone(clip), id, material_id: text.id, target_timerange: { start, duration } });
      return clips.at(-1);
    };
    // The part of "50%" that is new comes first.
    add('FIRST-PART', half, 1.2e6, 1e5);
    half.target_timerange = { start: 1.3e6, duration: 2e5 };
    // Not the rest of a word: another text beside a shorter "one", and the same text at another time.
    one.target_timerange.duration = 2e5;
    add('OTHER', one, .7e6, 2e5, ['one', 'uno']);
    four.target_timerange.duration = 2e5;
    add('LATER', four, 2.4e6, 3e5);
    clips.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  });
  inFile(({ cues }) => { ['won', 'half', 'tree', 'for'].forEach((text, i) => { cues[i].text = text; }); });
  await correct();
  assert.deepEqual(words(), [['won', .5, .699, 27], ['uno', .7, .9, 27], ['half', 1.2, 1.5, 27], ['tree', 1.6, 1.999, 27],
    ['for', 2, 2.2, 27], ['four', 2.4, 2.7, 27]]);
  // A copy right after a word that has its full length is a caption of its own too.
  inCapcut((doc, clips) => { clips.push({ ...structuredClone(clips.at(-1)), id: 'COPY', target_timerange: { start: 2.7e6, duration: 3e5 } }); });
  inFile(({ cues }) => { cues.at(-1).text = 'last'; });
  await correct();
  assert.deepEqual(words().slice(-2), [['last', 2.4, 2.699, 27], ['four', 2.7, 3, 27]]);
}, ['--lang', 'en']));

test('a text of three words or outside the places of a caption is named with its time, and safe on a text track of its own', () => corrected(async L => {
  const { inFile, inCapcut, correct, words } = L;
  inFile(({ cues }) => { cues[0].text = 'won'; });
  inCapcut((doc, clips) => {
    const add = (id, start, from, to, y) => {
      const text = structuredClone(wordsOf(doc, clips[3]));
      Object.assign(text, { id: `${id}-TEXT`, content: text.content.replace(from, to) });
      doc.materials.texts.push(text);
      const copy = structuredClone(clips[3]);
      copy.clip.transform.y = y;
      clips.push(Object.assign(copy, { id, material_id: text.id, target_timerange: { start, duration: 5e5 } }));
    };
    add('LINE', 5e6, 'four', 'Follow for more', -.46);
    add('HIGH', 6e6, 'four', 'wow', .8);
  });
  await refused(L, 'CAPTION_CLIP_OTHER', /not from the file: "Follow for more" at 5 s, "wow" at 6 s\. .*text track of its own/);
  inCapcut((doc, clips) => { doc.tracks.unshift({ ...structuredClone(doc.tracks.at(-1)), id: 'OWN', name: '', segments: clips.splice(4, 2) }); });
  await correct();
  assert.deepEqual(words().map(w => w.slice(0, 2)), [['Follow for more', 5], ['wow', 6], ['won', .5], ['٥٠٪', 1.2], ['three', 1.6], ['four', 2]]);
}, ['--lang', 'ar']));

test('the words of another caption layer do not go into the file', () => corrected(async ({ inFile, inCapcut, correct, words }) => {
  inCapcut((doc, clips) => { doc.tracks.unshift({ ...structuredClone(doc.tracks.at(-1)), id: 'SRT', name: 'captions', segments: [{ ...structuredClone(clips[0]), id: 'OTHER', target_timerange: { start: 3e6, duration: 4e5 } }] }); });
  inFile(({ cues }) => { cues[0].text = 'won'; });
  await correct();
  assert.deepEqual(words().map(w => w[0]), ['won', '٥٠٪', 'three', 'four']);
}, ['--lang', 'ar']));

test('a file whose list of clips is damaged is refused, and an empty one is filled from the timeline', () => corrected(async L => {
  const { file, run, inFile, correct, words } = L;
  await run('ripple', '--from', '0', '--to', '0.4');
  for (const clips of [null, 'abc', [], [null], [{ clip: 'x' }]]) {
    inFile(value => { value.written.clips = clips; value.cues[0].text = 'won'; });
    await refused(L, 'CAPTION_INPUT', /"written" in the file is damaged.*"cues" empty/);
  }
  inFile(value => { value.cues = []; });
  await correct();
  // A time that is no number is not counted with: the check of the cues names it.
  for (const cue of [null, { id: 'x', start: '3', end: '4', text: 'x' }]) {
    inFile(({ cues }) => { cues.push(cue); });
    await assert.rejects(correct(), { code: 'CAPTION_TIMING' });
    inFile(({ cues }) => { cues.pop(); });
  }
  const now = [['one', .1], ['50%', .8], ['three', 1.2], ['four', 1.6]];
  assert.deepEqual(words().map(w => w.slice(0, 2)), now);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cues.map(c => [c.text, c.start]), now);
}, ['--lang', 'en']));

test('CLI generation dry-run needs no ASR or source reads and writes nothing', async () => {
  const project=buildProject();let output='';const restore=setOutput(v=>{output+=v;return true;});
  try {await main(['captions','--project',project,'--dry-run']);assert.equal(JSON.parse(output).planOnly,true);
    assert.equal(fs.existsSync(path.join(project,'.capcutctl')),false);}
  finally {restore();fs.rmSync(path.dirname(project),{recursive:true,force:true});}
});

test('captions listen to the edit as it is after the wait for an export, not as it was before', async () => {
  const project = buildProject(), dir = path.dirname(project), log = path.join(dir, 'request.json'), python = path.join(dir, 'python3');
  fs.writeFileSync(python, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '-c') { process.stdout.write(args.length === 2 ? JSON.stringify({ v: [3, 12, 0], x: process.argv[1] }) : '[]'); process.exit(0); }
let text = ''; process.stdin.on('data', d => { text += d; }).on('end', () => {
  require('node:fs').writeFileSync(${JSON.stringify(log)}, text);
  process.stdout.write(${JSON.stringify(JSON.stringify({ version: 1, cues }))});
});
`, { mode: 0o755 });
  const before = process.env.CAPCUTCTL_PYTHON;
  process.env.CAPCUTCTL_PYTHON = python; resolvePython({ refresh: true });
  // The first look at CapCut stands for the wait: another command makes the edit shorter meanwhile.
  let looks = 0;
  const processProbe = () => {
    if (!looks++) applySpec(project, { version: 1, operations: [{ op: 'segment.remove', selector: { id: 'B' } }] }, { forceRunning: true });
    return { running: false, verified: true, pids: [] };
  };
  try {
    await runCaptions(project, {}, { processProbe });
    const { duration, language } = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.deepEqual([duration, language], [4, 'en'], 'the first language of the neutral profile, not Arabic for all');
    assert.equal(captionTrack(loadProject(project).groups[0].doc).segments.length, 2);
  } finally {
    if (before == null) delete process.env.CAPCUTCTL_PYTHON; else process.env.CAPCUTCTL_PYTHON = before;
    resolvePython({ refresh: true }); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('captions are made from the edited sound without a subtitle or text-shaping library', { skip: !hasBinary('ffmpeg') && 'needs ffmpeg' }, async () => {
  const project = buildProject(), dir = path.dirname(project), modules = path.join(dir, 'modules');
  fs.mkdirSync(modules);
  // Only the speech model is a stand-in. The libraries of the old burn-in path are there, but break on import.
  fs.writeFileSync(path.join(modules, 'mlx_whisper.py'), `
def transcribe(path, **_options):
    words = [{'word': w, 'start': s, 'end': e} for w, s, e in (('خليت', 0, .3), ('الـ', .3, .4), ('CV', .4, .8), ('برومت', .8, 1.1))]
    return {'language': 'ar', 'text': 'خليت الـ CV برومت', 'segments': [{'start': 0, 'end': 1.1, 'text': 'خليت الـ CV برومت', 'words': words}]}
`);
  for (const name of ['pysubs2', 'arabic_reshaper', 'bidi']) fs.writeFileSync(path.join(modules, `${name}.py`), 'raise ImportError(__name__)\n');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000:duration=15',
    '-f', 'wav', path.join(dir, 'face.mp4')]);
  const settings = { PYTHONPATH: modules, CAPCUTCTL_CAPTION_TEXT_CHAIN: 'off' };
  const before = Object.keys(settings).map(key => [key, process.env[key]]);
  Object.assign(process.env, settings);
  try {
    const { bundle } = await runCaptions(project, {}, { forceRunning: true });
    assert.equal(bundle.asr.backend, 'mlx-whisper');
    const doc = loadProject(project).groups[0].doc, texts = new Map(doc.materials.texts.map(m => [m.id, JSON.parse(m.content).text]));
    assert.deepEqual(captionTrack(doc).segments.map(s => [texts.get(s.material_id), s.target_timerange.start]),
      [['خليت', 0], ['الـ CV', 300000], ['برومبت', 800000]]);
  } finally {
    for (const [key, value] of before) if (value == null) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI cues dry-run validates without snapshots, font copies, or draft writes', async () => {
  const project = buildProject(), dir = path.dirname(project), input = path.join(dir,'cues.json');
  fs.writeFileSync(input, JSON.stringify({version:1,cues}));
  const before = fs.readFileSync(path.join(project,'draft_info.json'),'utf8');
  let result = ''; const restore = setOutput(v=>{result+=v;return true;});
  try {
    await main(['captions','--project',project,'--cues',input,'--dry-run']);
    assert.equal(JSON.parse(result).dryRun,true);
    assert.equal(fs.readFileSync(path.join(project,'draft_info.json'),'utf8'),before);
    assert.equal(fs.existsSync(path.join(project,'.capcutctl')),false);
    assert.equal(fs.existsSync(path.join(project,'Resources')),false);
  } finally {restore(); fs.rmSync(dir,{recursive:true,force:true});}
});

test('a Latin caption word keeps Western digits; an Arabic one gets Arabic-Indic', () => {
  assert.equal(captionDisplayText('GPT-5'), 'GPT-5');
  assert.equal(captionDisplayText('5'), '٥');
});

test('caption-style catches an English word styled apart from the Arabic ones', () => fixture(project => {
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  const doc = loadProject(project).groups[0].doc;
  const english = doc.materials.texts[1];
  english.font_name = 'Arial Unicode MS';
  const off = captionStyleDrift(doc).off;
  assert.equal(off.length, 1); assert.equal(off[0].text, 'الـ CV');
}));

test('captions --restyle puts an Arial English word back in the house style, keeping its text and place', () => fixture(project => {
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  const mutate = file => {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const m = doc.materials.texts[1];
    m.font_name = 'Arial Unicode MS'; m.font_size = 15;
    const content = JSON.parse(m.content); content.text = 'CV'; content.styles[0].size = 15; m.content = JSON.stringify(content);
    fs.writeFileSync(file, JSON.stringify(doc));
  };
  for (const g of loadProject(project).groups) for (const f of [g.canonical, ...(g.mirrors || [])]) if (fs.existsSync(f)) mutate(f);
  assert.equal(captionStyleDrift(loadProject(project).groups[0].doc).off.length, 1);
  const before = captionTrack(loadProject(project).groups[0].doc).segments.map(s => s.clip.transform);
  applySpec(project, {version:1, operations:[{op:'captions-restyle'}]}, {forceRunning:true});
  const doc = loadProject(project).groups[0].doc;
  assert.deepEqual(captionStyleDrift(doc).off, []);
  assert.equal(JSON.parse(doc.materials.texts[1].content).text, 'CV', 'a hand correction survives');
  assert.deepEqual(captionTrack(doc).segments.map(s => s.clip.transform), before);
}));

test('caption-style compares with the house spec: an all-Arial track and an English majority both fail', () => fixture(project => {
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  const doc = loadProject(project).groups[0].doc;
  for (const m of doc.materials.texts) m.font_name = 'Arial Unicode MS';
  assert.equal(captionStyleDrift(doc).off.length, 2, 'every word off the spec, even when they all agree');
  doc.materials.texts[0].font_name = 'Changa ExtraBold';
  assert.deepEqual(captionStyleDrift(doc).off.map(w => w.text), ['الـ CV'], 'the Arial word is the odd one, never the Changa one');
  captionTrack(doc).segments[0].clip.scale = {x: 1.4, y: 1.4};
  assert.equal(captionStyleDrift(doc).off.length, 2, 'a word scaled in the canvas is a different size');
}));

const textIdsReferenced = doc => new Set(doc.tracks.flatMap(t => (t.segments || []).map(s => s.material_id)));

test('an SRT caption track or CapCut subtitle track conflicts too, and the message names --replace', () => fixture(project => {
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  const srt = loadProject(project).groups[0].doc;
  const track = captionTrack(srt);
  track.name = 'captions';                                      // the older SRT `caption` op's default
  for (const s of track.segments) s.desc = '';
  assert.throws(() => opCaptions(srt, operation()), err => /CAPTION_CONFLICT/.test(err.message)
    && /captions \(srt, 2 words\)/.test(err.message) && /captions --replace/.test(err.message));
  const auto = loadProject(project).groups[0].doc;
  const autoTrack = captionTrack(auto);
  autoTrack.name = 'Text';
  for (const m of auto.materials.texts) m.type = 'subtitle';
  assert.throws(() => opCaptions(auto, operation()), err => /CAPTION_CONFLICT/.test(err.message) && /Text \(subtitle/.test(err.message));
}));

test('captions --replace swaps every caption layer for one, leaving no orphan text', () => fixture(project => {
  applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true});
  // A CapCut save strips desc: the track is no longer recognisably unchanged.
  for (const g of loadProject(project).groups) for (const file of g.mirrors) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const s of captionTrack(doc).segments) s.desc = '';
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  assert.throws(() => applySpec(project, {version:1, operations:[operation()]}, {forceRunning:true}), /captions --replace/);
  const out = applySpec(project, {version:1, operations:[operation({replace:true, cues:[{...cues[0], text:'تغيير'}, cues[1]]})]}, {forceRunning:true});
  assert.deepEqual(out.result[0].operations[0].replaced, [{name:'captions:suheil', kind:'captions', words:2}]);
  const doc = loadProject(project).groups[0].doc;
  assert.equal(doc.tracks.filter(t => t.type === 'text' && /^captions/.test(t.name || '')).length, 1);
  const live = textIdsReferenced(doc);
  assert.deepEqual(doc.materials.texts.filter(m => !live.has(m.id)), [], 'no orphan text materials');
  assert.deepEqual(doc.materials.texts.map(m => JSON.parse(m.content).text), ['تغيير', 'الـ CV']);
  const layers = captionLayers(doc);
  assert.equal(layers.length, 1);
  // A second identical run is still a no-op, replace or not.
  const again = applySpec(project, {version:1, operations:[operation({replace:true, cues:[{...cues[0], text:'تغيير'}, cues[1]]})]}, {forceRunning:true});
  assert.equal(again.result[0].operations[0].unchanged, true);
}));

test('CLI --cues forwards --replace; without it an existing layer refuses naming --replace', async () => {
  const project = buildProject(), dir = path.dirname(project), input = path.join(dir, 'cues.json');
  fs.writeFileSync(input, JSON.stringify({version:1, cues}));
  let output = ''; const restore = setOutput(v => { output += v; return true; });
  try {
    await main(['captions', '--project', project, '--cues', input, '--force-running']);
    fs.writeFileSync(input, JSON.stringify({version:1, cues:[{...cues[0], text:'تغيير'}, cues[1]]}));
    await assert.rejects(main(['captions', '--project', project, '--cues', input, '--force-running']), /captions --replace/);
    output = '';
    await main(['captions', '--project', project, '--cues', input, '--replace', '--force-running']);
    const doc = loadProject(project).groups[0].doc;
    assert.equal(doc.tracks.filter(t => (t.name || '').startsWith('captions')).length, 1);
    assert.deepEqual(doc.materials.texts.map(m => JSON.parse(m.content).text), ['تغيير', 'الـ CV']);
  } finally { restore(); fs.rmSync(dir, {recursive:true, force:true}); }
});

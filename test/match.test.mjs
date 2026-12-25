import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pythonForTool } from '../src/python.mjs';
import assert from 'node:assert/strict';
import {
  loadBoxesAtTimes, loadMatchInputs, tokenize, sentencesFromWords, timelineSentence, textScore, scorePair,
  alignMonotone, matchShots, readShotsFile, shotsToSpec, writersAccept, MATCH_WRITER_OPS,
  SKIP_SCORE, DEFAULT_MIN_MARGIN, sentenceKind,
} from '../src/match.mjs';
import { UPSCALE_REFUSE } from '../src/crispness.mjs';
import { applySpec, readJson } from '../src/core.mjs';
import { lintProjectBroll } from '../src/broll-lint.mjs';
import { loadVerifyShots } from '../src/verify.mjs';
import { buildProject } from './helpers/polish-project.mjs';

const box = (text, region, extra = {}) => ({
  text, region, conf: 0.9, x: extra.x ?? 0.3, y: extra.y ?? 0.4, w: extra.w ?? 0.2, h: extra.h ?? 0.06,
});

function words(pairs) {
  let t = 0;
  return pairs.map(([word, dur = 0.25]) => {
    const start = t;
    t += dur;
    const end = t;
    t += 0.05;
    return { word, start, end };
  });
}

function moment(start, boxes, extra = {}) {
  return { start, end: extra.end ?? start + 0.4, peak: extra.peak ?? 0.8, boxes };
}

test('tokenize drops stopwords and keeps content', () => {
  assert.deepEqual(tokenize('Look at the gold wave.'), ['gold', 'wave']);
  assert.ok(tokenize('I hit Publish.').includes('publish'));
  assert.ok(tokenize('I hit Publish.').includes('hit'));
});

test('sentencesFromWords splits on punctuation and pauses', () => {
  const rows = sentencesFromWords([
    { word: 'Hit', start: 0, end: 0.2 },
    { word: 'Publish.', start: 0.2, end: 0.5 },
    { word: 'Then', start: 2.0, end: 2.2 },
    { word: 'scroll.', start: 2.2, end: 2.5 },
  ]);
  assert.equal(rows.length, 2);
  assert.match(rows[0].text, /Publish/);
  assert.match(rows[1].text, /scroll/);
});

test('dropped words stay on the face (mapper → null)', () => {
  const sentence = sentencesFromWords(words([['Hello'], ['there.']]))[0];
  const dropped = timelineSentence(sentence, () => null);
  assert.equal(dropped.dropped, true);
  const result = matchShots({
    words: words([['Hello'], ['there.']]),
    moments: [moment(10, [box('Hello', 'canvas')])],
    mapper: () => null,
  });
  assert.equal(result.shots[0].decision, 'none');
  assert.ok(result.shots[0].reasons.includes('dropped-words'));
  assert.equal(result.shots[0].ops.length, 0);
});

test('correct alignment picks the moment whose canvas shows the words', () => {
  const result = matchShots({
    words: words([['I'], ['hit'], ['Publish.']]),
    moments: [
      moment(8, [box('Cancel', 'canvas')]),
      moment(20, [box('Publish', 'canvas')]),
    ],
    clicks: [{ type: 'click', vt: 20.0, nx: 0.4, ny: 0.5 }],
    mapper: t => t,
    screen: '/screen.mp4',
    width: 1920,
    height: 1080,
    mediaDuration: 60e6,
  });
  assert.equal(result.placed, 1);
  assert.equal(result.shots[0].decision, 'place');
  assert.equal(result.shots[0].moment.start, 20);
  assert.deepEqual(result.shots[0].ops.slice(0, 2).map(op => op.op), ['clip.add', 'layout.broll'], 'a landscape recording');
});

test('describes-vs-shows: chat text about gold wave loses to the canvas that shows it', () => {
  const chat = moment(12, [box('gold wave', 'chat', { x: 0.78, y: 0.2 })]);
  const canvas = moment(44, [
    box('GOLD', 'canvas', { x: 0.35, y: 0.4 }),
    box('WAVE', 'canvas', { x: 0.35, y: 0.52 }),
  ]);
  const result = matchShots({
    words: words([['Look'], ['at'], ['the'], ['gold'], ['wave.']]),
    moments: [chat, canvas],
    mapper: t => t,
    screen: '/screen.mp4',
  });
  assert.equal(result.shots[0].decision, 'place');
  assert.equal(result.shots[0].moment.start, 44);
  const chatScore = textScore('gold wave', chat.boxes);
  const canvasScore = textScore('gold wave', canvas.boxes);
  assert.ok(canvasScore.score > chatScore.score, { canvas: canvasScore, chat: chatScore });
  assert.equal(chatScore.chatOnly, true);
});

test('chat-only gold wave is not placed (no-B-roll beats a description)', () => {
  const result = matchShots({
    words: words([['Look'], ['at'], ['the'], ['gold'], ['wave.']]),
    moments: [moment(12, [box('gold wave', 'chat', { x: 0.8, y: 0.2 })])],
    mapper: t => t,
  });
  assert.equal(result.shots[0].decision, 'none');
  assert.ok(result.shots[0].ops.length === 0);
});

test('monotone DP refuses a backwards jump in the recording', () => {
  const result = matchShots({
    words: [
      { word: 'First', start: 0, end: 0.3 },
      { word: 'Publish.', start: 0.3, end: 0.6 },
      { word: 'Then', start: 4, end: 4.2 },
      { word: 'Cancel.', start: 4.2, end: 4.5 },
    ],
    moments: [
      moment(30, [box('Cancel', 'canvas')]),
      moment(80, [box('Publish', 'canvas')]),
    ],
    clicks: [
      { type: 'click', vt: 30 },
      { type: 'click', vt: 80 },
    ],
    mapper: t => t,
    screen: '/screen.mp4',
  });
  const placed = result.shots.filter(shot => shot.decision === 'place');
  const starts = placed.map(shot => shot.moment.start);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(starts[i] >= starts[i - 1], starts);
  }
  // Taking Publish@80 then Cancel@30 would jump backwards — at most one of those lands.
  assert.ok(placed.length <= 1 || starts[0] <= starts[1]);
  const cancelAfterPublish = placed.length === 2 && starts[0] === 80 && starts[1] === 30;
  assert.equal(cancelAfterPublish, false);
});

test('a moment is used at most once', () => {
  const shared = moment(15, [box('Publish', 'canvas')]);
  const result = matchShots({
    words: [
      { word: 'Hit', start: 0, end: 0.2 },
      { word: 'Publish.', start: 0.2, end: 0.5 },
      { word: 'Hit', start: 3, end: 3.2 },
      { word: 'Publish.', start: 3.2, end: 3.5 },
    ],
    moments: [shared],
    clicks: [{ type: 'click', vt: 15 }],
    mapper: t => t,
    screen: '/screen.mp4',
  });
  const placed = result.shots.filter(shot => shot.decision === 'place' && shot.moment?.start === 15);
  assert.equal(placed.length, 1, result.shots.map(s => s.decision));
  assert.equal(result.shots.filter(shot => shot.decision === 'none' || shot.decision === 'flag').length, 1);
});

test('two equally good moments are flagged, not placed', () => {
  const result = matchShots({
    words: words([['I'], ['hit'], ['Publish.']]),
    moments: [
      moment(10, [box('Publish', 'canvas')]),
      moment(40, [box('Publish', 'canvas')]),
    ],
    clicks: [{ type: 'click', vt: 10 }, { type: 'click', vt: 40 }],
    mapper: t => t,
    minMargin: DEFAULT_MIN_MARGIN,
    screen: '/screen.mp4',
  });
  assert.equal(result.shots[0].decision, 'flag');
  assert.ok(result.shots[0].reasons.includes('low-margin'));
  assert.ok(result.shots[0].score.margin < DEFAULT_MIN_MARGIN);
  assert.equal(result.shots[0].ops.length, 0);
});

test('no matching OCR means no B-roll', () => {
  const result = matchShots({
    words: words([['I'], ['think'], ['so.']]),
    moments: [moment(9, [box('Settings', 'toolbar')])],
    mapper: t => t,
  });
  assert.equal(result.none, result.sentences);
  assert.equal(result.placed, 0);
  assert.ok(result.shots.every(shot => shot.decision === 'none' && shot.ops.length === 0));
});

test('a shot that would exceed UPSCALE_REFUSE is demoted to flag', () => {
  const result = matchShots({
    words: words([['I'], ['hit'], ['Publish.']]),
    moments: [moment(20, [box('Publish', 'canvas')])],
    clicks: [{ type: 'click', vt: 20 }],
    mapper: t => t,
    screen: '/screen.mp4',
    canvas: { width: 1080, height: 1920 },
    sourceDims: { width: 320, height: 180 },
  });
  assert.equal(result.shots[0].decision, 'flag');
  assert.ok(result.shots[0].reasons.includes('UPSCALE_REFUSE'));
  assert.ok(UPSCALE_REFUSE < 4);
});

test('a shot that would trip BROLL_IN_MOTION is demoted to flag', () => {
  const result = matchShots({
    words: words([['I'], ['hit'], ['Publish.']]),
    moments: [moment(0, [box('Publish', 'canvas')], { end: 6, peak: 0.9 })],
    clicks: [{ type: 'click', vt: 0.1 }],
    mapper: t => t,
    screen: '/screen.mp4',
    canvas: { width: 1080, height: 1920 },
    sourceDims: { width: 1920, height: 1080 },
  });
  assert.equal(result.shots[0].decision, 'flag');
  assert.ok(result.shots[0].reasons.includes('BROLL_IN_MOTION'), result.shots[0].reasons);
});

test('--apply produces only ops the existing writers accept (dry-run path)', () => {
  const result = matchShots({
    words: words([['I'], ['hit'], ['Publish.']]),
    moments: [moment(20, [box('Publish', 'canvas')])],
    clicks: [{ type: 'click', vt: 20 }],
    mapper: t => t,
    screen: '/durable/screen.mp4',
    width: 1920,
    height: 1080,
    mediaDuration: 120e6,
    canvas: { width: 1080, height: 1920 },
    sourceDims: { width: 1920, height: 1080 },
  });
  assert.equal(result.shots[0].decision, 'place');
  const spec = shotsToSpec(result);
  assert.ok(spec.operations.length >= 1);
  for (const op of spec.operations) {
    assert.ok(MATCH_WRITER_OPS.includes(op.op), op.op);
  }
  const check = writersAccept(spec.operations);
  assert.equal(check.ok, true, check.rejected);
  assert.ok(!spec.operations.some(op => !MATCH_WRITER_OPS.includes(op.op)));
});

test('shotsToSpec never places a flagged shot even if leftover ops remain', () => {
  const spec = shotsToSpec({
    shots: [
      { decision: 'flag', ops: [{ op: 'layout.screen', media: '/screen.mp4', at: 1, duration: 2, src: 0 }] },
      { decision: 'none', ops: [{ op: 'clip.add', media: '/screen.mp4', at: 2, duration: 1 }] },
      { decision: 'place', ops: [{ op: 'layout.screen', media: '/screen.mp4', at: 4, duration: 2, src: 10, width: 900, height: 1200 }] },
    ],
  });
  assert.equal(spec.operations.length, 1);
  assert.equal(spec.operations[0].at, 4);
});

test('alignMonotone skips a weak pair rather than forcing a match', () => {
  const { assignment } = alignMonotone(
    [{ id: 's0' }],
    [{ start: 1 }],
    [[{ total: SKIP_SCORE - 0.1 }]],
  );
  assert.equal(assignment[0], null);
});

test('scorePair weights canvas above chat for the same tokens', () => {
  const sentence = { text: 'gold wave' };
  const chat = scorePair(sentence, { start: 1, end: 1.4, peak: 0.8, boxes: [box('gold wave', 'chat')] });
  const canvas = scorePair(sentence, { start: 2, end: 2.4, peak: 0.8, boxes: [box('gold wave', 'canvas')] });
  assert.ok(canvas.total > chat.total);
  assert.ok(chat.total < SKIP_SCORE);
  assert.ok(canvas.total > SKIP_SCORE);
});

test('a recording without a list of its changes is refused with the way on, never answered with "no B-roll"', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-match-plain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const screen = path.join(dir, 'my "$(id)" take.mp4');
  fs.writeFileSync(screen, 'a recording');
  assert.throws(() => loadMatchInputs({ screen, projectDir: dir }), error => {
    assert.deepEqual([error.code, error.exitCode], ['MATCH_NO_CHANGES', 2]);
    assert.ok(error.message.includes(`capcutctl find "WORDS" --media '${screen}' --shows`), error.message);
    return true;
  });
  fs.writeFileSync(path.join(dir, 'change.ndjson'), '');
  assert.throws(() => loadMatchInputs({ screen, projectDir: dir }), { code: 'MATCH_NO_TRANSCRIPT' }, 'an rl2 take goes on');
});

// Exercise the real Python bridge: ordinary recordings exceed spawnSync's 1 MiB default.
test('matcher reads OCR payloads larger than 1 MiB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-match-ocr-'));
  try {
    const media = path.join(dir, 'screen.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=1', media]);
    const tools = fileURLToPath(new URL('../tools', import.meta.url));
    execFileSync(pythonForTool('find.py').executable, ['-c', [
      'import sys,json',
      'sys.path.insert(0,sys.argv[1])',
      'import find',
      'media,cache=sys.argv[2:]',
      'boxes=[dict(text="label"*100,conf=0.9,x=0.1,y=0.2,w=0.3,h=0.1,region="canvas")]*300',
      'record=find._ocr_record(media,find.source_token(media),1,{0:{"text":"labels","boxes":boxes}})',
      'find.ocr_cache_path(media,cache_dir=cache).write_text(json.dumps(record))',
    ].join(';'), tools, media, dir]);
    const result = loadBoxesAtTimes(media, Array.from({ length: 10 }, (_, i) => i / 10), { cacheDir: dir });
    assert.ok(JSON.stringify(result).length > 1024 * 1024);
    assert.equal(result['0.9'].length, 300);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OCR fragments of one or two characters never match a token', () => {
  assert.equal(textScore('the login button', [{ text: 'o', region: 'canvas' }, { text: 'In', region: 'canvas' }]).score, 0);
  assert.ok(textScore('publish', [box('Publishing', 'canvas')]).score > 0);
  assert.ok(textScore('github', [box('GitHub', 'canvas')]).score > 0);
  assert.ok(textScore('github', [box('Git Hub', 'canvas')]).score > 0);
});

test('Levantine fillers drop out and Arabic action verbs make an action', () => {
  assert.deepEqual(tokenize('يعني اضغط على زر النشر'), ['اضغط', 'زر', 'النشر']);
  assert.equal(sentenceKind('يعني اضغط على زر النشر'), 'action');
  assert.equal(sentenceKind('هلق كبس هون'), 'action');
});

function twoShortSentences(secondStart, firstWords = [
  { word: 'Open', start: 10.0, end: 10.2 },
  { word: 'Figma.', start: 10.2, end: 10.4 },
]) {
  return matchShots({
    words: [
      ...firstWords,
      { word: 'Export', start: secondStart, end: secondStart + 0.2 },
      { word: 'PNG.', start: secondStart + 0.2, end: secondStart + 0.4 },
    ],
    moments: [
      moment(30, [box('Figma', 'canvas')]),
      moment(60, [box('Export PNG', 'canvas')]),
    ],
    clicks: [{ type: 'click', vt: 30 }, { type: 'click', vt: 60 }],
    mapper: t => t,
    screen: '/screen.mp4', width: 720, height: 1050, mediaDuration: 120e6,
  });
}

test('a padded short sentence is clamped to the next placed shot', () => {
  const result = twoShortSentences(10.6);
  const [first, second] = result.shots;
  assert.equal(first.decision, 'place', JSON.stringify(first));
  assert.equal(second.decision, 'place', JSON.stringify(second));
  assert.equal(first.onScreen, 0.6);
  assert.ok(Math.abs(first.source.out - (first.source.in + 0.6)) < 1e-9, first.source);
  assert.ok(first.reasons.includes('clamped-to-next'));
  const screens = shotsToSpec(result).operations.filter(op => op.op === 'layout.screen')
    .sort((a, b) => a.at - b.at);
  assert.equal(screens.length, 2);
  assert.ok(screens[0].at + screens[0].duration <= screens[1].at + 1e-9, screens);
  assert.ok(Math.abs(screens[0].srcDur - screens[0].duration) < 1e-9, screens[0]);
  assert.ok(!shotsToSpec(result).operations.some(op => op.op === 'pace'));
});

test('a shot with under 0.4s before the next one becomes a flag', () => {
  const result = twoShortSentences(10.3, [{ word: 'Figma.', start: 10.0, end: 10.2 }]);
  const first = result.shots[0];
  assert.equal(first.decision, 'flag');
  assert.ok(first.reasons.includes('overlaps-next'));
  assert.equal(first.ops.length, 0);
  assert.equal(result.flagged, 1);
  assert.equal(result.placed, 1);
});

test('shotsToSpec refuses overlapping screen shots on one track', () => {
  const op = (id, at) => ({ op: 'layout.screen', media: '/s.mp4', at, duration: 1, src: 0, track: 'screen', desc: `match:${id}`, width: 900 });
  const shots = [op('s0', 1), op('s1', 1.5)].map(one => ({ decision: 'place', ops: [one] }));
  // The same when one of the two stands in the project already.
  for (const placed of [[], shots.slice(0, 1), shots.slice(1)]) {
    assert.throws(() => shotsToSpec({ shots }, { standing: new Set(shotsToSpec({ shots: placed }).clips) }), error => error.code === 'CLIP_OVERLAP'
      && error.exitCode === 2 && /match:s0/.test(error.message) && /match:s1/.test(error.message));
  }
  const two = [op('s0', 1), { ...op('s1', 1.5), track: 'other' }];
  assert.equal(shotsToSpec({ shots: [{ decision: 'place', ops: two }] }).operations.length, 2, 'two lanes of his own can show at one time');
});

/** A small project, and one shot list after the other put into it: [recording, start, more]. */
const SIZES = { 'laptop.mp4': [1920, 1080], 'ultrawide.mp4': [2560, 1080], 'phone.mp4': [720, 1050] };
function placeLists(...lists) {
  const dir = buildProject(), base = path.dirname(dir), file = path.join(base, 'shots.json');
  for (const name of Object.keys(SIZES)) fs.writeFileSync(path.join(base, name), name);
  const probe = media => { const [width, height] = SIZES[path.basename(media)]; return { width, height, duration: 60e6 }; };
  const clips = copy => {
    const doc = readJson(path.join(dir, copy, 'draft_info.json')), found = [];
    for (const track of doc.tracks) for (const segment of track.segments || []) {
      const media = path.basename(doc.materials.videos.find(m => m.id === segment.material_id)?.path || '').split('__').at(-1);
      if (SIZES[media]) found.push({ media, lane: track.name, at: segment.target_timerange.start / 1e6, id: segment.id, clip: segment.clip });
    }
    return found.sort((a, b) => a.at - b.at);
  };
  const after = lists.map(list => {
    fs.writeFileSync(file, JSON.stringify(list.map(([media, start, more]) => (
      { decision: 'place', media, timeline: { start, end: start + 1 }, source: { in: 1, out: 2 }, ...more }))));
    applySpec(dir, shotsToSpec(readShotsFile(file), { probe }), { forceRunning: true });
    return clips('.');
  });
  assert.deepEqual(clips('Timelines/TIMELINE-ONE'), after.at(-1), 'both copies of the project say the same');
  return { dir, after };
}

test('a landscape shot is framed by its own clip, whatever the shots are called', () => {
  const scales = clips => clips.map(row => `${row.media} ${row.clip.scale.x.toFixed(3)}`);
  assert.deepEqual(scales(placeLists([['laptop.mp4', 0.5], ['ultrawide.mp4', 2.5]]).after[0]), ['laptop.mp4 1.053', 'ultrawide.mp4 1.405']);
  assert.deepEqual(scales(placeLists([['ultrawide.mp4', 0.5], ['laptop.mp4', 2.5]]).after[0]), ['ultrawide.mp4 1.405', 'laptop.mp4 1.053']);
  // `match` counts from s0 in each run: the second list must not touch the clip of the first.
  const [first, both] = placeLists([['laptop.mp4', 0.5, { id: 's0', row: 400 }]], [['ultrawide.mp4', 5, { id: 's0' }]]).after;
  assert.deepEqual(both[0], first[0], 'the older clip stays as it was');
  assert.deepEqual(scales(both), ['laptop.mp4 1.053', 'ultrawide.mp4 1.405']);
});

test('a laptop shot and a phone shot stand in one project, in every order', () => {
  const laptop = at => ['laptop.mp4', at], phone = at => ['phone.mp4', at];
  for (const lists of [[[laptop(0.5), phone(2.5)]], [[phone(0.5), laptop(2.5)]], [[laptop(0.5)], [phone(2.5)]], [[phone(0.5)], [laptop(2.5)]]]) {
    const placed = placeLists(...lists).after.at(-1);
    assert.deepEqual(Object.fromEntries(placed.map(row => [row.media, row.lane])), { 'laptop.mp4': 'screen-wide', 'phone.mp4': 'screen' },
      JSON.stringify(lists));
  }
  assert.throws(() => placeLists([laptop(0.5), phone(1)]), { code: 'CLIP_OVERLAP' }, 'the card would hide the split');
});

test('the list that match makes can be placed as it is, also when a sentence names something on the screen', () => {
  for (const media of ['laptop.mp4', 'phone.mp4']) {
    const [width, height] = SIZES[media], spoken = [{ word: 'press', start: 1, end: 1.3 }, { word: 'publish', start: 1.4, end: 1.8 }];
    const { shots: [shot] } = matchShots({ words: spoken, moments: [moment(5, [box('Publish', 'toolbar')])], mapper: t => t,
      screen: media, width, height, mediaDuration: 60e6, minMargin: 0 });
    assert.deepEqual([shot.decision, shot.punchOn], ['place', 'Publish']);
    assert.deepEqual(placeLists([[media, 1, shot]]).after[0].map(row => [row.media, row.at]), [[media, 1]]);
  }
});

test('match --apply a second time leaves the shots alone that stand in the project', async t => {
  const { main, setOutput } = await import('../src/cli.mjs');
  const dir = buildProject(), screen = path.join(path.dirname(dir), 'laptop.mp4'), file = path.join(path.dirname(dir), 'shots.json');
  fs.writeFileSync(screen, 'laptop');
  const shot = start => ({ decision: 'place', timeline: { start, end: start + 1 }, source: { in: 1, out: 2 } });
  let printed = '';
  t.after(setOutput(chunk => { printed += chunk; return true; }));
  const apply = async (...shots) => {
    printed = '';
    fs.writeFileSync(file, JSON.stringify({ screen, width: 1920, height: 1080, mediaDuration: 60e6, shots }));
    await main(['match', '--project', dir, '--shots', file, '--apply', '--force-running', '--json']);
    return JSON.parse(printed);
  };
  const starts = () => readJson(path.join(dir, 'draft_info.json')).tracks.find(track => track.name === 'screen-wide').segments
    .map(segment => segment.target_timerange.start / 1e6);
  assert.ok((await apply(shot(1))).applied.snapshot);
  const again = await apply(shot(1));
  assert.deepEqual([again.applied, again.reason], [false, 'every placed shot stands in the project already']);
  await apply(shot(1), shot(5));
  assert.deepEqual(starts(), [1, 5], 'a list that grows places the new shot');
});

test('the checks know every placed shot as a recording, in the split and in the card', () => {
  for (const media of ['laptop.mp4', 'phone.mp4']) {
    const { dir } = placeLists([[media, 1, { timeline: { start: 1, end: 1.5 }, source: { in: 1, out: 1.5 } }]]);
    const doc = readJson(path.join(dir, 'draft_info.json')), lint = lintProjectBroll(doc, { projectDir: dir });
    assert.deepEqual((lint.issues || lint.findings).map(row => row.code), ['BROLL_TOO_SHORT'], media);
    assert.equal(loadVerifyShots({ doc, projectDir: dir }).length, 1, media);
    // A long wait and then a result: the wait runs fast, and the result plays at normal speed.
    const [clips] = placeLists([[media, 1, { timeline: { start: 1, end: 3 }, source: { in: 1, out: 6 }, resultAt: 5 }]]).after;
    assert.deepEqual(clips.map(row => row.at.toFixed(2)), ['1.00', '1.17'], media);
  }
});

test('a shot written by hand needs its recording, its place and its source window, nothing more', () => {
  const probe = file => { assert.equal(file, '/takes/screen.mp4'); return { width: 900, height: 1200, duration: 60e6 }; };
  const mine = { id: 'mine', decision: 'place', media: '/takes/screen.mp4', timeline: { start: 4, end: 7.2 }, source: { in: 31.5, out: 34.7 } };
  const [op, ...more] = shotsToSpec({ shots: [mine] }, { probe }).operations;
  assert.deepEqual(more, []);
  assert.deepEqual([op.op, op.media, op.at, op.duration, op.src, op.srcDur.toFixed(3), op.width, op.height, op.mediaDuration],
    ['layout.screen', '/takes/screen.mp4', 4, 3.2, 31.5, '3.200', 900, 1200, 60e6], 'the size is measured, never the preset\'s');
  assert.equal(writersAccept([op]).ok, true);
  assert.equal(shotsToSpec({ shots: [{ ...mine, source: { in: 31.5 } }] }, { probe }).operations[0].srcDur.toFixed(3), '3.200', 'at normal speed when no end is given');

  // The list of `match` knows its recording: a flag that somebody decided on needs one word changed.
  const listed = twoShortSentences(10.3, [{ word: 'Figma.', start: 10.0, end: 10.2 }]);
  assert.equal(listed.screen, '/screen.mp4');
  const flag = listed.shots.find(shot => shot.decision === 'flag');
  Object.assign(flag, { decision: 'place', timeline: { start: 2, end: 3 }, onScreen: 1 });
  const placed = shotsToSpec(listed, { probe: () => assert.fail('the list has the size already') }).operations.filter(row => row.op === 'layout.screen');
  assert.deepEqual(placed.map(row => [row.at, row.width]).sort(([a], [b]) => a - b), [[2, 720], [10.3, 720]]);

  // A landscape recording has no place in the framed card: it goes into the split, and two of them never stand on each other.
  const wide = { probe: () => ({ width: 1920, height: 1080, duration: 60e6 }) };
  const [add, frame, ...rest] = shotsToSpec({ shots: [mine] }, wide).operations;
  assert.deepEqual([rest.length, add.op, add.media, add.at, add.width, frame.op, frame.selector, frame.row, frame.scale.toFixed(4)],
    [0, 'clip.add', '/takes/screen.mp4', 4, 1920, 'layout.broll', { id: add.id }, 540, '1.0535']);
  assert.equal(shotsToSpec({ shots: [{ ...mine, row: 200 }] }, wide).operations[1].row, 200);
  assert.equal(writersAccept([add, frame]).ok, true);
  assert.throws(() => shotsToSpec({ shots: [mine, { ...mine, id: 'next', timeline: { start: 6, end: 8 } }] }, wide), { code: 'CLIP_OVERLAP' });

  // The same for a shot with its own operations: without a size the clip took the size of the face.
  const own = { op: 'clip.add', media: '/takes/screen.mp4', at: 1, duration: 2 };
  const [sized] = shotsToSpec({ shots: [{ decision: 'place', ops: [own] }] }, wide).operations;
  assert.deepEqual(sized, { ...own, width: 1920, height: 1080, mediaDuration: 60e6, id: sized.id });
  assert.equal(shotsToSpec({ shots: [{ decision: 'place', ops: [{ ...own, width: 5 }] }] }, wide).operations[0].width, 5);
  // A list from `match --out` has the operations in it. A time that somebody changes there makes another clip of it.
  const [moved, framed] = shotsToSpec({ shots: [{ decision: 'place', ops: [{ ...add, at: 5 }, frame] }] }, wide).operations;
  assert.notEqual(moved.id, add.id);
  assert.deepEqual([moved.at, framed.selector], [5, { id: moved.id }]);

  // The list names its recordings from its own folder, wherever the command runs.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-shots-'));
  fs.writeFileSync(path.join(dir, 'shots.json'), JSON.stringify([{ ...mine, media: 'screen.mp4' }, { decision: 'place', ops: [{ op: 'clip.add', media: '../b.mp4' }] },
    { ...mine, media: '~/c.mp4' }]));
  const read = readShotsFile(path.join(dir, 'shots.json')).shots;
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepEqual([read[0].media, read[1].ops[0].media, read[2].media],
    [path.join(dir, 'screen.mp4'), path.join(path.dirname(dir), 'b.mp4'), path.join(os.homedir(), 'c.mp4')]);

  for (const bad of [{ media: undefined }, { timeline: undefined }, { timeline: { start: 4 } }, { source: undefined }]) {
    assert.throws(() => shotsToSpec({ shots: [{ ...mine, ...bad }] }, { probe }),
      error => error.code === 'BAD_SHOTS' && /^Shot mine .*"media".*"timeline".*"source"/.test(error.message), JSON.stringify(bad));
  }
});

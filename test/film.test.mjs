import './helpers/neutral-profile.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { allSegments, applySpec, doctor, readJson, stableJson } from '../src/core.mjs';
import { createProject } from '../src/create.mjs';
import { normalizePlan, runBuild } from '../src/build.mjs';
import { probeAudioDuration } from '../src/local-audio.mjs';
import { main, setOutput } from '../src/cli.mjs';
import { capcutResave } from './helpers/capcut-resave.mjs';
import { projectFingerprint } from './helpers/cli-project.mjs';
import { tmpDir } from './helpers/tmp.mjs';

const film = (name, run) => test(name, { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && 'needs ffmpeg' }, run);
const FRAME = 1e6 / 30, us = frame => Math.round(frame * FRAME);

/**
 * A sound at level 0.1 with one loud moment of 5 ms, and a click before it that is as loud but shorter: `top` is their peak,
 * `loudAt` the second of the loud moment. `sides`: how loud each channel is.
 */
function wav(file, seconds, { loudAt = 0, top = 0.5, sides = [1] } = {}) {
  const n = Math.round(seconds * 48000), wide = 2 * sides.length, data = Buffer.alloc(44 + wide * n);
  data.write('RIFF', 0); data.writeUInt32LE(36 + wide * n, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20);
  data.writeUInt16LE(sides.length, 22); data.writeUInt32LE(48000, 24); data.writeUInt32LE(48000 * wide, 28); data.writeUInt16LE(wide, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(wide * n, 40);
  for (let i = 0; i < n; i++) {
    const loud = [[loudAt, 240], [loudAt / 2, 120]].some(([from, long]) => i >= from * 48000 && i < from * 48000 + long);
    const v = Math.round((loud ? top : 0.1) * 32768) * (i % 2 ? -1 : 1);
    sides.forEach((side, j) => data.writeInt16LE(Math.round(v * side), 44 + wide * i + 2 * j));
  }
  fs.writeFileSync(file, data);
}
const video = (file, seconds, codec = ['-pix_fmt', 'yuv420p'], size = '90x160') => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi',
  '-i', `color=c=red@0.5:s=${size}:r=30:d=${seconds},format=rgba`, ...codec, file]);
const ALPHA = ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le'];
/** Red, green and blue in the middle of the first frame. */
const middle = file => [...execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-frames:v', '1', '-vf', 'crop=1:1:45:80,format=rgba', '-f', 'rawvideo', '-'])].slice(0, 3);

let media = null;
function makeMedia() {
  media = tmpDir('capcutctl-film-media-');
  const at = file => path.join(media, file);
  wav(at('h1.wav'), 1); wav(at('s1.wav'), 1.5); wav(at('s2.wav'), 0.8); wav(at('song.wav'), 6);
  wav(at('pop.wav'), 0.3, { loudAt: 0.11, sides: [0.3, -1] });                  // in a mix to one channel the sides cancel out
  video(at('face.mp4'), 3); video(at('scene.mp4'), 3); video(at('card.mp4'), 1); video(at('end.mp4'), 1);
}

/** h1 is at frame 0, s1 at 43 (its file starts 3 frames earlier), s2 at 90, the tail at 114, the end at 144. */
function fixture(change = () => {}) {
  if (!media) makeMedia();
  const dir = tmpDir('capcutctl-film-'), at = file => path.join(dir, file);
  fs.cpSync(media, dir, { recursive: true, preserveTimestamps: true });
  const plan = {
    version: 1,
    lines: [{ id: 'h1', file: 'h1.wav', gap: 0.41 }, { id: 's1', file: 's1.wav', lead: '3f', gap: '5f', gain: 1 }, { id: 's2', file: 's2.wav' }],
    picture: [
      { file: 'face.mp4', from: 0, src: 0.5, push: 0.03, punch: [['h1+0.5', 1.08]] },
      { file: 'scene.mp4', from: 's1' },
      { file: 'end.mp4', from: 'tail', name: 'ender: bye', shake: false },
      { file: 'card.mp4', from: 's1+5f', to: 's1+25f', track: 'Cards' },
    ],
    shakes: [['h1+15f', 24], ['tail+2f', 10]],
    sounds: [{ at: 's1+5f', file: 'pop.wav', peak: -12 }, { at: 0, file: 'pop.wav', peak: -12 }, { at: 's1+6f', file: 'pop.wav', peak: -20 }],
    music: { file: 'song.wav', gain: -6 },
    captions: { language: 'en', cues: [{ id: 1, text: 'hello', start: 0, end: 'h1+0.5' }, { id: 2, text: 'two words', start: 's2', end: 's2+0.5' }] },
    tail: 1,
  };
  change(plan, at);
  const project = createProject('film', { root: at('library'), blank: true, forceRunning: true }).project;
  const build = (options = {}) => runBuild(project, normalizePlan(structuredClone(plan), { baseDir: dir }), { forceRunning: true, ...options });
  return { at, plan, project, build };
}

const docOf = project => readJson(path.join(project, 'draft_info.json'));
const onTracks = (doc, test) => doc.tracks.filter(track => test.test(track.name)).flatMap(track => track.segments);
const spans = segments => segments.map(({ target_timerange: { start, duration } }) => [start, start + duration]);
/** What a person changes in CapCut lands in both copies of the project. */
function byHand(project, change) {
  for (const base of [project, path.join(project, 'Timelines', docOf(project).id)]) {
    const doc = readJson(path.join(base, 'draft_info.json'));
    change(doc);
    for (const name of ['draft_info.json', 'draft_info.json.bak', 'template-2.tmp']) fs.writeFileSync(path.join(base, name), stableJson(doc));
  }
}
/** A picture that an ordinary command puts into the project, for half a second. */
const ownCard = (project, media, track, at) => applySpec(project, { version: 1, operations: [{ op: 'clip.add', media, track, at, duration: 0.5, volume: 0, generated: true,
  width: 90, height: 160, mediaDuration: 1e6, desc: 'my own card' }] }, { forceRunning: true });
const errorsOf = project => doctor(project).issues.filter(issue => issue.level === 'error');
/** What the keys of a clip show at one frame of the film: [scale, x, y], x and y in half canvases. */
function shown(segment, frame) {
  const { target_timerange: target, source_timerange: source, clip } = segment;
  const t = source.start + (us(frame) - target.start) * source.duration / target.duration;
  return [['KFTypeScaleX', clip.scale.x], ['KFTypePositionX', clip.transform.x], ['KFTypePositionY', clip.transform.y]].map(([type, still]) => {
    const keys = segment.common_keyframes?.find(k => k.property_type === type)?.keyframe_list;
    if (!keys) return still;
    const next = Math.max(1, keys.findIndex(k => k.time_offset >= t - 1)), [a, b] = [keys[next - 1], keys[next]];
    return a.values[0] + (b.values[0] - a.values[0]) * (t - a.time_offset) / (b.time_offset - a.time_offset);
  });
}
/** A sound file as numbers, every channel after the other, and the second at which its loudest 5 ms start. */
function heard(file, channels = 1) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-ar', '48000', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  const wave = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)), long = 240 * channels;
  let most = 0, loudest = 0;
  for (let i = 0; i + long <= wave.length; i += channels) {
    if (Math.abs(wave[i + channels - 1]) < 0.4 && i) continue;                  // it starts on a loud sample
    const energy = wave.subarray(i, i + long).reduce((sum, v) => sum + v * v, 0);
    if (energy > most + 1e-6) { most = energy; loudest = i / channels / 48000; }
  }
  return { wave, loudest };
}
const fileOf = (doc, segment) => doc.materials.audios.find(({ id }) => id === segment.material_id).path;
const near = (got, want, by, why) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < by), `${why}: ${got} is not ${want}`);

film('a film stands on its voice lines, and a longer line moves everything after it', async () => {
  const { at, plan, project, build } = fixture((plan, at) => {
    plan.style = 'demo';
    plan.captions.cues[0].text = '100%';
    fs.writeFileSync(at('cues.json'), JSON.stringify(plan.captions));             // and its language is "en"
    plan.captions = { cues: 'cues.json' };
  });
  byHand(project, doc => { doc.config.export_range = { start: 0, duration: us(20) }; });
  const made = await build();
  assert.deepEqual(made.stages.film.lines.map(line => Math.round(line.start * 30)), [0, 43, 90]);
  assert.equal(made.gate.checks.find(({ id }) => id === 'graphic-cadence').target, 7, 'the pace of the style "demo"');
  assert.equal(readJson(path.join(project, '.capcutctl', 'gate.json')).verdict, made.gate.verdict);
  let doc = docOf(project);
  assert.equal(doc.config.export_range, null, 'the whole film goes out');
  const pictures = onTracks(doc, /^(content|Cards)$/), used = new Set(doc.tracks.flatMap(track => track.segments).map(segment => segment.material_id));
  assert.deepEqual(pictures.map(({ desc, volume, render_index: layer }) => [desc, volume, layer > pictures[0].render_index]),
    [['face: face', 0, false], ['scene: scene', 0, false], ['ender: bye', 0, false], ['graphics: card', 0, true]], 'pictures are silent, and the card lies above');
  assert.deepEqual([...doc.materials.videos, ...doc.materials.audios].filter(({ id, path: file }) => used.has(id) && !file.startsWith(project)), [], 'the project has a copy of each file');
  assert.deepEqual(onTracks(doc, /^Voice/).map(segment => segment.desc), ['voice: h1', 'voice: s1', 'voice: s2']);
  assert.equal(doc.duration, us(144));
  assert.deepEqual(spans(onTracks(doc, /^Voice/)).map(([start]) => start), [0, us(40), us(90)], 'the file of s1 starts 3 frames before its words');
  assert.deepEqual(spans(onTracks(doc, /^content$/)), [[0, us(43)], [us(43), us(114)], [us(114), us(144)]], 'no gap, no overlap, not by a microsecond');
  assert.deepEqual(spans(onTracks(doc, /^Cards$/)), [[us(48), us(68)]]);
  // The loudest moment of the pop is 0.11 s inside its file. At frame 0 the file must start inside.
  const pops = onTracks(doc, /^Sound/).sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  near(pops.map(s => s.target_timerange.start / 1e6 + heard(fileOf(doc, s), 2).loudest), [0, 48 / 30, 49 / 30], 3e-5, 'the loudest moment lands on its time');
  assert.deepEqual([...new Set(pops.map(s => s.desc))], ['sfx:file:pop.wav']);
  assert.deepEqual(doc.tracks.filter(track => /^Sound/.test(track.name)).map(track => track.segments.length), [2, 1], 'sounds that overlap lie on two tracks');
  near(pops.map(s => s.volume), [-12, -12, -20].map(dB => 10 ** (dB / 20) / 0.5), 1e-4, 'a sound gets as loud as the plan says');
  near([onTracks(doc, /^Voice/)[1].volume, onTracks(doc, /^Music/)[0].volume], [10 ** (1 / 20), 10 ** (-6 / 20)], 1e-6, 'gain');
  assert.deepEqual(spans(onTracks(doc, /^Music/)), [[0, us(144)]], 'the song ends with the film');
  const fade = ({ extra_material_refs: refs }) => doc.materials.audio_fades.find(({ id }) => refs.includes(id))?.fade_out_duration;
  assert.deepEqual([/^Voice/, /^Sound/, /^Music/].map(name => [...new Set(onTracks(doc, name).map(fade))]), [[undefined], [undefined], [60000]], 'the cut song ends on a fade, and the pops fade in their own files');
  const words = () => onTracks(doc, /^captions/).map(({ material_id: id }) => JSON.parse(doc.materials.texts.find(text => text.id === id).content).text);
  assert.deepEqual([spans(onTracks(doc, /^captions/)), words()], [[[0, us(15)], [us(90), us(105)]], ['100%', 'two words']]);
  assert.deepEqual(errorsOf(project), []);

  wav(at('s1.wav'), 2);
  plan.captions.language = 'ar';
  assert.equal((await build()).upToDate, undefined, 'the file changed, so the film is not up to date');
  doc = docOf(project);
  assert.equal(doc.duration, us(159));
  assert.deepEqual(spans(onTracks(doc, /^Voice/)).map(([start]) => start), [0, us(40), us(105)]);
  assert.deepEqual(spans(onTracks(doc, /^content$/)), [[0, us(43)], [us(43), us(129)], [us(129), us(159)]]);
  assert.deepEqual([spans(onTracks(doc, /^captions/)), words()], [[[0, us(15)], [us(105), us(120)]], ['١٠٠٪', 'two words']], 'the language of the plan wins');
  assert.deepEqual(errorsOf(project), []);
});

// 1 Jan 2027: a motor stopped 65 ms too early with a click, and clicks came soft and late. CapCut had moved and stretched them.
film('a sound that does not fit whole frames plays from a copy that does, and its own file stays as it is', async () => {
  const { at, plan, project, build } = fixture((plan, at) => { wav(at('s2.wav'), 0.815); plan.sounds.length = 1; });
  const files = ['h1.wav', 's2.wav', 'pop.wav'], bytes = () => files.map(file => fs.readFileSync(at(file)).toString('base64')), was = bytes();
  await build();
  const doc = docOf(project), sounds = onTracks(doc, /^(Voice|Sound|Music)/);
  for (const time of spans(sounds).flat()) assert.ok(Math.abs(time - us(Math.round(time / FRAME))) <= 1, `${time} is no whole frame`);
  assert.deepEqual(bytes(), was);
  const copyOf = name => fileOf(doc, sounds.find(({ desc }) => desc.endsWith(name)));
  /** Silence, then the samples of the file up to its fade, then silence up to the last frame. */
  const holds = (name, file, { channels = 1, before, all, fade = 0 }) => {
    const copy = heard(copyOf(name)).wave, own = heard(at(file)).wave, start = before * channels, loud = own.length - fade * channels;
    assert.equal(copy.length, all * channels, `${file}: whole frames`);
    assert.ok([...copy.subarray(0, start), ...copy.subarray(start + own.length)].every(v => v === 0), `${file}: silence around it`);
    assert.ok(own.subarray(0, loud).every((v, i) => Math.abs(v - copy[start + i]) < 1e-5), `${file}: its own samples`);
  };
  holds('s2', 's2.wav', { before: 0, all: 25 * 1600 });                           // 24.45 frames
  holds('pop.wav', 'pop.wav', { channels: 2, before: 1120, all: 10 * 1600, fade: 2880 });   // from frame 44.7 to 53.7
  assert.equal(fs.readFileSync(copyOf('h1')).toString('base64'), was[0], 'a file that fits is used as it is');
  plan.captions.cues[0].text = 'hi';
  await build();
  assert.deepEqual(onTracks(docOf(project), /^(Voice|Sound|Music)/).map(segment => path.basename(fileOf(docOf(project), segment))),
    sounds.map(segment => path.basename(fileOf(doc, segment))), 'the next build makes the same copies again');
});

film('the camera pushes, punches on its frame, and shakes every picture that may shake', async () => {
  const { project, build } = fixture(plan => {
    plan.tail = '31f';                                                          // one frame more than end.mp4 has
    plan.picture.push({ file: 'scene.mp4', from: 0, to: '14f', track: 'Path', keys: [[0, 1, 540, 960], ['10f', 2, 1080, 0]] },
      { file: 'scene.mp4', from: '50f', to: '80f', track: 'Small', scale: 0.5, pos: [270, 480] });
  });
  await build();
  const doc = docOf(project), [face, scene, end] = onTracks(doc, /^content$/);
  near(shown(face, 0), [1, 0, 0], 1e-6, 'the first frame');
  near(shown(face, 14), [1 + 0.03 * 14 / 30, 0, -0.03 * 14 / 30 * 250 / 960], 1e-5, 'the push goes toward the eyes, 250 px above the middle');
  // The punch jumps 70 % of the way on its frame and the shake starts there: 24 px, scale + 24/470.
  const grow = 1 + 24 / 470, scale = 1.08 - 0.08 * 0.3, y = (scale - 1) * 250 * grow + 1.2 * 24 * Math.sin(0.9);
  near(shown(face, 15), [scale * grow, 24 * Math.cos(0.4) / 540, -y / 960], 1e-5, 'the punch and the shake');
  assert.ok(Math.abs(shown(face, 27)[1] * 540) < 0.5, 'the shake dies out');
  near(shown(face, 42), [1.08 + 0.03 * 27 / 30, 0, -(0.08 + 0.03 * 27 / 30) * 250 / 960], 1e-5, 'the push goes on after the punch');
  assert.ok(!scene.common_keyframes?.length && !end.common_keyframes?.length, 'a picture that does not move has no keys');
  assert.deepEqual([end.target_timerange.duration, end.source_timerange.duration], [us(145) - us(114), 1e6], 'a clip that is one frame too short plays a hair slower');
  near(shown(onTracks(doc, /^Path$/)[0], 5), [1.5, 0.5, 0.5], 1e-5, 'keys go straight from one to the next');
  near(shown(onTracks(doc, /^Path$/)[0], 13), [2, 1, 1], 1e-5, 'and the last one holds');
  near(shown(onTracks(doc, /^Small$/)[0], 60), [0.5, -0.5, 0.5], 1e-5, 'pos is the middle of the picture');
});

film('the same plan twice changes nothing, and --force places only the clips of the plan again', async () => {
  const { plan, project, build } = fixture();
  await build();
  const once = projectFingerprint(project), first = docOf(project);
  assert.equal((await build()).upToDate, true);
  assert.equal(projectFingerprint(project), once);

  // A person moves a clip of the plan, copies another one, and adds a clip at the end of the film.
  const card = onTracks(first, /^Cards$/)[0], pop = onTracks(first, /^Sound-2$/)[0], hand = (id, start) => ({ ...structuredClone(card), id, extra_material_refs: [],
    target_timerange: { start: us(start), duration: us(20) } });
  byHand(project, doc => {
    onTracks(doc, /^Cards$/)[0].target_timerange.start = us(50);
    doc.tracks.find(track => track.name === 'Sound-2').segments.push({ ...structuredClone(pop), id: 'POP-OF-A-PERSON', target_timerange: { ...pop.target_timerange, start: us(100) } });
    doc.tracks.splice(3, 0, { ...structuredClone(doc.tracks[2]), id: 'TRACK-OF-A-PERSON', name: 'mine', segments: [hand('CARD-OF-A-PERSON', 50), hand('LATE', 150)] });
  });
  const own = doc => allSegments(doc).filter(({ segment }) => /PERSON|LATE/.test(segment.id)).map(({ track, segment }) => [track.name, segment]);
  const theirs = own(docOf(project));
  assert.equal(theirs.length, 3);
  assert.equal((await build()).upToDate, true, 'the plan did not change, so the work of a person stays');
  assert.equal(onTracks(docOf(project), /^Cards$/)[0].target_timerange.start, us(50));

  assert.equal((await build({ force: true })).upToDate, undefined);
  const again = docOf(project), place = ([name, { id, target_timerange }]) => [name, id, target_timerange];
  assert.equal(onTracks(again, /^Cards$/)[0].target_timerange.start, us(48), 'the clip of the plan is back in its place');
  assert.deepEqual(own(again).map(place), theirs.map(place));
  assert.equal(again.duration, us(170), 'the film is as long as the last clip of the person');
  for (const kind of ['Voice', 'content', 'Cards', 'captions']) assert.equal(onTracks(again, new RegExp(`^${kind}`)).length, onTracks(first, new RegExp(`^${kind}`)).length, kind);
  const ids = [...again.tracks, ...again.tracks.flatMap(track => track.segments), ...Object.values(again.materials).flat()].map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, 'no id twice');
  assert.deepEqual(errorsOf(project), []);
  plan.pauses = ['s2'];
  assert.equal((await build()).upToDate, true, 'a pause changes no clip');
  assert.deepEqual(readJson(path.join(project, '.capcutctl', 'build.json')).pauses, [3], 'but export reads it here');
});

film('all faults of a plan come in one message, and nothing is written', async () => {
  const { project, build } = fixture(plan => {
    plan.grafics = [];                                                          // 1 a key that does not exist
    plan.lines.push({ file: 'h1.wav', at: 's2+0.5' });                          // 2 no id, 3 two voices at once
    plan.picture[0].file = 'none.mp4';                                          // 4 no file
    plan.picture[0].pushh = 1;                                                  // 5 a typing error
    plan.picture[1].to = 's1+30f';                                              // 6 a gap in the main track
    plan.picture[2].from = 'tail-5f';                                           // 7 the file is too short
    plan.picture.push({ file: 'card.mp4', from: 's1+20f', to: 's1+30f', track: 'Cards' },   // 8 an overlap
      { file: 'card.mp4', from: 's9', to: 's1', track: 'More' });               // 9 a line that does not exist, at two places
    plan.shakes.push(['s9+0.2', 8]);
    plan.sounds.push({ at: 'end+1', file: 'pop.wav', peak: -12 }, { at: 's2', file: 'pop.wav' }, { at: 's2', file: 'pop.wav', peak: 0 },
      { at: '-3f', file: 'pop.wav', peak: -12 });                               // 10 to 13
    plan.captions.cues.push({ id: 3, text: 'three words here', start: 's2+0.6', end: 's2+0.7' });   // 14
    plan.captions.cues[0].postion = 20;                                         // 15 a typing error in a caption
  });
  const before = projectFingerprint(project);
  await assert.rejects(build(), error => {
    assert.equal(error.code, 'PLAN_INVALID');
    for (const text of [/^PLAN_INVALID: The film plan has 15 faults\. Nothing was written\./, /unknown key "grafics"/, /lines\[3\] \(h1\.wav\): needs an "id"/, /line s2 speaks until/,
      /picture\[0\] \(none\.mp4\): there is no file/, /unknown key "pushh"/, /captions, cue 1 "hello": unknown key "postion" \(there is id, text, start, end, position\)/, /main track is empty from 2\.43 s \(s1\+30f\) to 4\.\d+ s/, /ender: bye\): needs 1\.17 s, but its file has 1\.00 s/,
      /picture\[4\] \(card\.mp4\): starts at 2\.10 s \(s1\+20f\), but picture\[3\] \(card\.mp4\) on the same track ends at 2\.27 s/, /shakes\[2\], picture\[5\] \(card\.mp4\) from: there is no line "s9" \(there is h1, s1, s2, tail, end\)/,
      /sounds\[3\] \(pop\.wav\): is at .* but the film ends at/, /sounds\[4\] \(pop\.wav\): needs "peak"/, /4\.4 dB too quiet for this level: make it louder, or ask for -4\.4 dB at most/,
      /"-3f" is before the film starts/, /Cue 3 "three words here".*split it into 2 cues/]) assert.match(`PLAN_INVALID: ${error.message.replace(/^PLAN_INVALID: /, '')}`, text);
    return true;
  });
  assert.equal(projectFingerprint(project), before);
});

film('a plan with one fault names it', async () => {
  const { at, plan, project } = fixture();
  video(at('half.mp4'), 3, undefined, '1080x960');
  wav(at('mute.wav'), 1, { sides: [0, 0] });
  fs.writeFileSync(at('cues.json'), JSON.stringify({ language: 5, cues: plan.captions.cues }));
  const nothing = 'ffprobe finds no picture in this file: name a video, a PNG or a JPG';
  for (const [change, text] of [
    [({ lines }) => { lines[2].id = 's1'; }, 'lines[2] (s1): needs an "id" of letters and digits that no other line has (not "tail" or "end")', 'more'],
    // Without the length of that line the film would end at 3.30 s, but a sound at 4.50 s is no fault.
    [({ lines, sounds }) => { lines[1].file = 'none.wav'; sounds[0].at = 4.5; }, `lines[1] (s1): there is no file ${at('none.wav')}`],
    [({ lines }) => { lines[1].file = 'mute.wav'; }, 'lines[1] (s1): the file is silent'],
    [({ lines }) => { Object.assign(lines[0], { at: '1f', lead: '3f' }); }, 'lines[0] (h1): its file starts before the film does'],
    [({ lines }) => { lines[0].gap = -5; }, 'lines[0] (h1) gap: must be 0 or more, not -5'],
    [({ lines }) => { lines[2].lead = 0.8; }, 'lines[2] (s2) lead: must be shorter than the file, which has 0.80 s'],
    [wrong => { wrong.lines = []; }, 'lines: the film needs at least one voice line', 'more'],
    [wrong => { wrong.tail = '-3f'; }, 'tail: must be 0 or more, not "-3f"', 'more'],
    [({ picture }) => { picture[1].from = 's9'; }, 'picture[1] (scene.mp4) from: there is no line "s9" (there is h1, s1, s2, tail, end)'],
    [({ picture }) => { picture[2].to = 'end-5f'; }, 'picture: the main track is empty from 4.63 s (s2+49f) to 4.80 s (s2+54f)'],
    [({ picture }) => { Object.assign(picture[3], { from: 'end-5f', to: 'end+5f' }); }, 'picture[3] (card.mp4): ends at 4.97 s (s2+59f), but the film ends at 4.80 s (s2+54f)'],
    [({ picture }) => { picture[3].to = 's1'; }, 'picture[3] (card.mp4): starts at 1.60 s (s1+5f), but ends at 1.43 s (s1+0f)'],
    [({ picture }) => { delete picture[3].to; }, 'picture[3] (card.mp4): needs "to": only on the main track a clip runs to the next one'],
    [({ picture }) => { picture[3].track = '2nd'; }, 'picture[3] (card.mp4): "track" must be a name that starts with a letter'],
    [({ picture }) => { picture[3].name = 5; }, 'picture[3] (5): "name" must be text'],
    [({ picture }) => { picture[3].shake = 'no'; }, 'picture[3] (card.mp4): "shake" must be true or false'],
    [({ picture }) => { picture[3].file = 'pop.wav'; }, `picture[3] (pop.wav): ${nothing}`],
    [({ picture }) => { picture[3].file = '.'; }, `picture[3] (.): ${nothing}`],
    [({ picture }) => { picture[0].keys = [[0, 1, 540, 960]]; }, 'picture[0] (face.mp4): "keys" are the whole camera: leave out scale, pos, push, punch'],
    [({ picture }) => { picture[3].keys = [[0, 0, 540, 960]]; }, 'picture[3] (card.mp4) keys[0] scale: must be a number from 0.01 to 10, not 0'],
    [({ picture }) => { picture[0].punch[0][1] = -1; }, 'picture[0] (face.mp4) punch[0] scale: must be a number from 0.01 to 10, not -1'],
    [({ picture }) => { picture[0].punch[0][1] = 108; }, 'picture[0] (face.mp4) punch[0] scale: must be a number from 0.01 to 10, not 108'],
    [({ picture }) => { picture[1].scale = 317; }, 'picture[1] (scene.mp4) scale: must be a number from 0.01 to 10, not 317'],
    [({ picture }) => { picture[0].push = 1.02; }, 'picture[0] (face.mp4) push: must be a number from -0.5 to 0.5 (the growth in one second: 0.02 is 2 %), not 1.02'],
    [({ picture }) => { picture[1].push = -0.5; }, 'picture[1] (scene.mp4): the picture shrinks to nothing at 3.43 s (s2+13f): its "push" and the "shakes" take too much away'],
    [({ picture }) => { Object.assign(picture[0], { file: 'half.mp4', name: 'face: half' }); },
      'picture[0] (face: half): its file is exactly half of the canvas, so a part of the face was cut off before: use the whole take, with "scale" and "pos"'],
    [({ captions }) => { captions.language = 5; }, 'captions: "language" must be text, such as "en" or "ar"'],
    [({ captions }) => { captions.cues = 'cues.json'; delete captions.language; }, 'captions: "language" must be text, such as "en" or "ar"'],
  ].map(([change, line, more]) => [change, { code: 'PLAN_INVALID', message: more ? new RegExp(line.replace(/[()[\]]/g, '\\$&'))
    : `The film plan has 1 fault. Nothing was written.\n  ${line}` }])) {
    const wrong = structuredClone(plan);
    change(wrong);
    await assert.rejects(runBuild(project, normalizePlan(wrong, { baseDir: at('.') }), { dryRun: true }), text);
  }
});

film('a clip that is not from the plan stops the build where it is in the way, and stays', async () => {
  const { at, project, build } = fixture();
  ownCard(project, at('card.mp4'), 'Cards', 1.8);
  const before = projectFingerprint(project);
  await assert.rejects(build(), /picture\[3\] \(card\.mp4\): the clip "my own card" lies in its place \(track "Cards", 1\.80 to 2\.30 s\)/);
  assert.equal(projectFingerprint(project), before);
});

film('captions of a person, and tracks in another order than in the plan, stop the build', async () => {
  const { plan, project, build } = fixture(({ picture }) => picture.push({ file: 'card.mp4', from: 's2', to: 's2+10f', track: 'Titles' }));
  await build();
  plan.picture.reverse();
  byHand(project, doc => { onTracks(doc, /^captions/)[0].id = 'WORD-OF-A-PERSON'; });
  await assert.rejects(build(), /has 2 faults\..*\n  captions: track "captions:.*" has captions that are not from this plan.*\n  picture: track "Cards" lies above another track in the plan, but below it in the project/);
});

film('a change by hand on a clip of the plan goes back with a warning that names it, and the save of CapCut is no change', async () => {
  const { plan, project, build } = fixture();
  await build();
  const next = time => Math.round(Math.ceil(time / FRAME - 0.001) * FRAME), clip = (doc, track, i = 0) => onTracks(doc, track)[i];
  byHand(project, doc => {                                                       // CapCut: a sound starts and ends on the next frame
    Object.assign(doc, capcutResave(doc));
    const sounds = onTracks(doc, /^(Voice|Sound|Music)/), before = spans(sounds);
    for (const { target_timerange: range } of sounds) {
      const end = next(range.start + range.duration);
      range.start = next(range.start);
      range.duration = end - range.start;
    }
    near(spans(sounds).flat(), before.flat(), 2, 'every sound stands on whole frames, so CapCut moves none');
    clip(doc, /^Sound/).target_timerange.start += 20000;                           // it did move those of an older version, by less than a frame
    for (const picture of onTracks(doc, /^(content|Cards)$/)) {                    // and every picture gets what it had not
      doc.materials.speeds.push({ id: `SPEED-${picture.id}`, type: 'speed', speed: 1 });
      (picture.extra_material_refs ||= []).push(`SPEED-${picture.id}`);
    }
  });
  plan.captions.cues[0].text = 'hi';
  assert.deepEqual((await build()).warnings, []);

  byHand(project, doc => {
    clip(doc, /^Music/).volume = 0.1;
    clip(doc, /^Cards$/).target_timerange.start += us(1);
    clip(doc, /^content$/).common_keyframes[0].keyframe_list[1].values[0] += 0.01;
    const text = doc.materials.texts.find(({ id }) => id === clip(doc, /^captions/, 1).material_id);
    text.content = text.content.replace('two words', 'too words');
    doc.tracks.find(({ name }) => name === 'Sound-2').segments = [];
    doc.materials.texts.find(({ id }) => id === clip(doc, /^captions/).material_id).text_color = '#FF0000';
    (doc.materials.transitions ||= []).push({ id: 'TRANSITION-OF-A-PERSON', type: 'transition' });
    clip(doc, /^content$/, 1).extra_material_refs.push('TRANSITION-OF-A-PERSON');
  });
  const same = await build();
  assert.match(same.note, /^1 of 13 clips of this plan are gone/, 'the same plan leaves everything as it is');
  const dry = await build({ dryRun: true });
  assert.deepEqual([dry.stages.film.sounds, dry.warnings], [3, []], 'a dry run still prints the film, and nothing goes back');
  plan.captions.cues[0].text = 'hello';
  const goesBack = clips => [`changed since the last build, but the plan places these clips again as it says: ${clips}. To keep a change, write it into the plan`];
  assert.deepEqual((await build({ dryRun: true })).warnings, goesBack('face: face at 0.00 s (keys); scene: scene at 1.43 s (effects); graphics: card at 1.60 s (start); '
    + 'music: song.wav at 0.00 s (volume); sfx:file:pop.wav at 1.50 s (deleted); "hi" at 0.00 s (style); "two words" at 3.00 s (text)'));
  // What the plan says too does not go back.
  plan.music.gain = -20;
  plan.picture[3].from = 's1+6f';
  plan.captions.cues[1].text = 'too words';
  plan.sounds.pop();
  assert.deepEqual((await build()).warnings, goesBack('face: face at 0.00 s (keys); scene: scene at 1.43 s (effects); "hi" at 0.00 s (style)'));
  byHand(project, doc => { clip(doc, /^Cards$/).clip.transform.x = 0.3; });
  plan.picture.pop();
  assert.deepEqual((await build()).warnings, [], 'a clip that the plan no longer has does not come back');
  byHand(project, doc => { for (const track of doc.tracks) track.segments = []; });
  assert.equal((await build()).upToDate, undefined, 'without any clip of the plan the film is built again');
});

film('a sound that somebody cut in two stops the build, and a copy of it stays', async () => {
  const { plan, project, build } = fixture();
  await build();
  const built = docOf(project);
  plan.captions.cues[0].text = 'hi';
  /** The line s1 (1.33 to 2.83 s) again as a clip of a person, on a material of its own, as CapCut does it for a second half. */
  const again = change => byHand(project, doc => {
    Object.assign(doc, structuredClone(built));
    const track = doc.tracks.find(({ name }) => name === 'Voice'), left = track.segments[1], right = { ...structuredClone(left), id: 'OF-A-PERSON', material_id: 'SOUND-OF-A-PERSON', extra_material_refs: [] };
    doc.materials.audios.push({ ...structuredClone(doc.materials.audios.find(m => m.id === left.material_id)), id: 'SOUND-OF-A-PERSON' });
    doc.tracks.push({ ...structuredClone(track), id: 'TRACK-OF-A-PERSON', name: 'mine', segments: [right] });
    change(left, right, track, doc);
  });
  const cut = (left, right) => {
    for (const range of ['target_timerange', 'source_timerange']) { right[range].start += 700000; right[range].duration -= 700000; left[range].duration = 700000; }
  };
  const twice = at => new RegExp(`has 1 fault\\..*\\n  track "mine": the clip at ${at} s was cut off "voice: s1" of this plan and would play twice: delete that clip$`);
  again(cut);
  await assert.rejects(build(), twice('2\\.03'));
  plan.captions.cues[0].text = 'hello';
  assert.equal((await build()).upToDate, true, 'the plan did not change, so the edit stays as it is');
  assert.equal((await build({ dryRun: true })).stages.film.sounds, 3, 'and a dry run of it finds no fault');
  plan.captions.cues[0].text = 'hi';
  again((left, right, track) => { cut(left, right); track.segments.splice(1, 1); });          // and only the second half is left
  await assert.rejects(build(), twice('2\\.03'));
  again((left, right) => { cut(left, right); left.target_timerange.start += us(20); });       // cut, and then the first half moved
  await assert.rejects(build(), twice('2\\.03'));
  again((left, right) => { left.target_timerange.start = right.target_timerange.start += us(20); cut(left, right); });   // moved, and then cut
  await assert.rejects(build(), twice('2\\.70'));
  again((left, right) => { cut(left, right); right.target_timerange.start -= 300000; });       // a pause cut out, and the rest moved up
  await assert.rejects(build(), twice('1\\.73'));
  again((left, right) => {                                                    // the first words cut off, and the rest moved to the front
    left.source_timerange = { start: 700000, duration: left.source_timerange.duration - 700000 };
    left.target_timerange.duration -= 700000;
    right.target_timerange.duration = right.source_timerange.duration = 700000;
    right.target_timerange.start = us(100);
  });
  await assert.rejects(build(), twice('3\\.33'));
  again((left, right) => { cut(left, right); left.target_timerange.duration = left.source_timerange.duration = 900000; });   // cut, and then the first half made longer again
  await assert.rejects(build(), twice('2\\.03'));
  for (const [change, start, end] of [
    [() => {}, us(40), us(85)],
    [(left, right) => {                                                         // some words of the line again, later in the film
      Object.assign(right, { target_timerange: { start: us(60), duration: 1e6 }, source_timerange: { start: 0, duration: 1e6 } });
    }, us(60), us(60) + 1e6],
    // The sound that a person took out of the picture of the plan, and made shorter.
    [(left, right, track, doc) => {
      const [, scene] = onTracks(doc, /^content$/), path = doc.materials.videos.find(m => m.id === scene.material_id).path;
      doc.materials.audios.at(-1).path = path;
      Object.assign(right, { target_timerange: { start: us(43), duration: 1e6 }, source_timerange: { start: 0, duration: 1e6 } });
    }, us(43), us(43) + 1e6],
  ]) {
    again(change);
    await build({ force: true });
    assert.deepEqual(spans(onTracks(docOf(project), /^mine$/)), [[start, end]]);
  }
  // The film plays the first 4.8 of 6 seconds of the song. Its last second is no piece of that.
  again((left, right, track, doc) => {
    const { path, duration } = doc.materials.audios.find(({ id }) => id === onTracks(doc, /^Music/)[0].material_id);
    Object.assign(doc.materials.audios.at(-1), { path, duration });
    Object.assign(right, { target_timerange: { start: us(60), duration: 1e6 }, source_timerange: { start: 5e6, duration: 1e6 } });
  });
  await build({ force: true });
  assert.equal(onTracks(docOf(project), /^mine$/).length, 1);
});

film('CapCut must be closed before the files are read, and a project that changes meanwhile stops the build', async t => {
  const { at, plan, project, build } = fixture();
  await build();
  plan.picture[0].file = 'none.mp4';
  await assert.rejects(build({ forceRunning: false }), { code: 'CAPCUT_RUNNING' });
  plan.picture[0].file = 'face.mp4';
  const slow = normalizePlan(structuredClone(plan), { baseDir: at('.') }), abs = slow.abs;
  const mine = () => onTracks(docOf(project), /^mine/).length;
  // Another command adds a sound while build reads s2.wav. The next build would take that sound for one of the plan.
  slow.abs = file => {
    if (file === 's2.wav') applySpec(project, { version: 1, operations: [{ op: 'sfx.place', file: at('pop.wav'), track: 'mine', cues: [{ at: 1 }] }] }, { forceRunning: true });
    return abs(file);
  };
  await assert.rejects(runBuild(project, slow, { force: true, forceRunning: true }), { code: 'PROJECT_CHANGED' });
  assert.equal(mine(), 1);
  // The film and its record are one write: a film without a record would be the work of a person for each later build.
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    assert.notEqual(file, path.join(project, '.capcutctl', 'build.json'));
    return write(file, ...rest);
  });
  await build({ force: true });
  await build({ force: true });
  assert.equal(mine(), 1);
});

film('an overlay gets the alpha that CapCut needs, and its own file stays as it is, also in the project folder', async () => {
  const { at, plan, project, build } = fixture();
  const own = path.join(project, 'mograph', 'title.mov'), copy = () => {
    const doc = docOf(project);
    return doc.materials.videos.find(m => m.id === onTracks(doc, /^Cards$/)[0].material_id).path;
  };
  fs.mkdirSync(path.dirname(own));
  video(own, 1, ALPHA);
  plan.picture[3].file = own;
  await build();
  const first = copy(), { mtimeMs } = fs.statSync(first);
  near(middle(own), [255, 0, 0], 4, 'the file of the plan');
  near(middle(first), [127, 0, 0], 4, 'its copy');
  await build({ force: true });
  assert.deepEqual([copy(), fs.statSync(first).mtimeMs], [first, mtimeMs], 'the copy is used again');
  // Rendered again, as long as before, and this time with the alpha that CapCut needs.
  fs.copyFileSync(first, own);
  await build();
  assert.ok(copy() !== own && copy() !== first);
  near(middle(copy()), [127, 0, 0], 4, 'nothing to convert');
});

film('the copy of an overlay never lands behind a link', async () => {
  const { at, project, build } = fixture(({ picture }) => { picture[3].file = 'card.mov'; });
  video(at('card.mov'), 1, ALPHA);
  fs.mkdirSync(at('elsewhere'));
  fs.mkdirSync(path.join(project, 'Resources'), { recursive: true });
  fs.symlinkSync(at('elsewhere'), path.join(project, 'Resources', 'CapcutctlMedia'));
  await assert.rejects(build(), { code: 'PROJECT_FILE_SCOPE' });
  assert.deepEqual(fs.readdirSync(at('elsewhere')), []);
});

film('a film keeps its record in a project that has a parked range', async () => {
  for (const [start, then] of [[2e6, 4.8e6], [30e6, 30e6]]) {                     // in the way of the film, which moves it, and far behind it
    const { project, build } = fixture(), file = path.join(project, '.capcutctl', 'created.json');
    fs.writeFileSync(file, stableJson({ ...readJson(file), preserved: { start, end: start + 1e6 }, contentEnd: 1e6 }));
    byHand(project, doc => { doc.duration = start + 1e6; });
    await build();
    assert.equal(readJson(file).preserved.start, then);
    assert.equal((await build()).upToDate, true, 'it knows its clips');
    // A write that changes the end of the film writes that into the same record, next to what its caller writes.
    const own = path.join(project, '.capcutctl', 'own.json'), [last] = onTracks(docOf(project), /^content$/).slice(-1);
    applySpec(project, { version: 1, operations: [{ op: 'segment.remove', selector: { id: last.id } }] },
      { forceRunning: true, extraWrites: () => [{ file: own, data: '{}' }] });
    assert.deepEqual([readJson(file).contentEnd, fs.existsSync(own)], [3.8e6, true]);
  }
});

film('a dry run prints the film and writes nothing', async t => {
  const { at, plan, project } = fixture(({ music, picture }) => {
    picture[3].file = 'card.mov';
    music.file = 'pop.wav';
    picture[0].punch.push(['s1+1', 1.1]);
  });
  video(at('card.mov'), 1, ALPHA);
  fs.writeFileSync(at('edit.json'), JSON.stringify(plan));
  ownCard(project, at('card.mp4'), 'mine', 3);
  const before = projectFingerprint(project);
  let out = '';
  t.after(setOutput(text => { out += text; }));
  await main(['build', '--project', project, '--edit', at('edit.json'), '--dry-run']);
  assert.match(out, /line +h1 +0\.00 s, 1\.00 s long\n +line +s1 +1\.43 s, 1\.40 s long\n +line +s2 +3\.00 s, 0\.80 s long/);
  assert.match(out, /picture +content 3 clips, Cards 1 clip\n +sounds +3 sounds, 2 captions\n +end +4\.80 s\n +others +not from the plan: 1 clip \(mine, 3\.00 to 3\.50 s\)\nWARN picture\[0\] \(face\.mp4\): the punch at 2\.43 s \(s1\+30f\) is not inside the clip.*\nWARN the music ends at 0\.30 s/);
  assert.equal(projectFingerprint(project), before);
});

film('the example in the guide is a plan that builds, and the gate has nothing against it', async () => {
  const guide = fs.readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8').split('## A film from voice lines')[1];
  const { at, project, build } = fixture(plan => {
    for (const key of Object.keys(plan)) delete plan[key];
    Object.assign(plan, JSON.parse(/```json\n([\s\S]*?)```/.exec(guide)[1]));
  });
  for (const folder of ['voice', 'face', 'media', 'sfx', 'music']) fs.mkdirSync(at(folder));
  video(at('long.mp4'), 12);
  const files = [...guide.matchAll(/"file": "(.*?)"/g)].map(([, file]) => file);
  for (const file of files) if (/wav$/.test(file)) wav(at(file), /music/.test(file) ? 12 : 1.8); else fs.copyFileSync(at('long.mp4'), at(file));
  const { stages, warnings, gate } = await build();
  assert.deepEqual([stages.film.lines.map(line => line.id), stages.film.tracks, stages.film.sounds, stages.film.captions, warnings, gate.failed],
    [['hook', 'proof', 'how'], { content: 5, Titles: 1 }, 3, 2, [], []]);
  const [, face] = onTracks(docOf(project), /^content$/), [from, to] = [0, 20].map(i => shown(face, 24 + i));
  assert.equal(face.desc, 'face: take-1', 'its folder is called "face"');
  assert.ok(to[2] < from[2], 'so it grows toward the eyes');
});

film('an ordinary plan does not build over a film', async () => {
  const { project, build } = fixture();
  await build();
  await assert.rejects(runBuild(project, normalizePlan({ version: 1 }), { forceRunning: true }), { code: 'PLAN_KIND' });
});

film('the length of a sound is asked once, and again when the file changes', () => {
  const file = path.join(tmpDir('capcutctl-film-'), 'a.wav'), bin = tmpDir('capcutctl-film-bin-'), log = path.join(bin, 'log'), before = process.env.PATH;
  const real = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'ffprobe'), `#!/bin/sh\necho asked >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${before}`;
  try {
    wav(file, 1);
    assert.deepEqual([probeAudioDuration(file), probeAudioDuration(file)], [1, 1]);
    wav(file, 2);
    assert.equal(probeAudioDuration(file), 2);
    assert.equal(fs.readFileSync(log, 'utf8'), 'asked\nasked\n');
  } finally { process.env.PATH = before; }
});

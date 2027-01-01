/**
 * A whole film from one edit.json. `build` comes here when the plan has `lines`: the film is made
 * of separate voice lines and rendered pictures, and every time in the plan counts from a line, so
 * a longer line moves everything after it.
 *
 *   compile  the plan → whole frames → the ordinary operations (clip.add, sfx.place, captions …).
 *            All faults come in one message, before anything is written.
 *   write    one transaction: the clips of the last build go out, the new ones come in.
 *
 * `.capcutctl/build.json` holds the clips that the last build placed, and how each of them looked.
 * Every other clip belongs to a person and stays as it is.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILD_STATE_RELATIVE, CapcutError, LOCAL_MEDIA_DIR, allSegments, applySpec, assertCapcutClosed, cloneOrCopy, isStageDir, loadWorkingDoc,
  managedFile, materialIndex, readJson, requireBinary, sanitizeName, seededId, sha256, shownDoc, stableJson,
} from './core.mjs';
import { isAlphaProres, premultiplyFile } from './alpha.mjs';
import { isCaptionTrack, validateCaptionCues } from './captions.mjs';
import { probeMedia } from './create.mjs';
import { textOf } from './diff.mjs';
import { foldBuildStages, gateReport, writeGateRecord } from './gate.mjs';
import { probeAudioDuration } from './local-audio.mjs';
import { assertOrigin } from './origin.mjs';
import { isNamedFace } from './polish.mjs';
import { applyStyle, loadProfile } from './profile.mjs';

const KEYS = {
  plan: ['version', 'lines', 'picture', 'shakes', 'sounds', 'music', 'captions', 'tail', 'profile', 'style', 'pauses', 'notes'],
  lines: ['id', 'file', 'gap', 'lead', 'gain', 'at'],
  picture: ['file', 'from', 'to', 'src', 'name', 'track', 'scale', 'pos', 'push', 'punch', 'keys', 'shake'],
  sounds: ['at', 'file', 'peak'],
  music: ['file', 'gain'],
  captions: ['cues', 'language'],
  cue: ['id', 'text', 'start', 'end', 'position'],
};
const CAMERA = ['scale', 'pos', 'push', 'punch'];
const MAIN = 'content';
/** The highest clip volume that finished films use. Above it nobody has heard what CapCut does. */
const MAX_VOLUME = 1.2;
/** A picture that is smaller than this part of its size is gone. */
const MIN_SCALE = 0.01;
/** A sound ends on a short fade: a wave that is cut clicks. */
const FADE_S = 0.06;
const SHAKE_FRAMES = 13, PUNCH_FRAMES = 6;
/** A face grows toward its eyes. On a full-frame face they are this part of the height above the middle. */
const EYES = 250 / 1920;

/** The rules of assertOrigin in the words of a plan, which has no flags. */
const ORIGIN_FAULTS = {
  EPHEMERAL_MEDIA: 'its file lies in a temporary folder and will be deleted: move it to a folder that stays',
  PREFRAMED_MEDIA: 'its file is exactly half of the canvas, so a part of the face was cut off before: use the whole take, with "scale" and "pos"',
};

const r6 = n => Math.round(n * 1e6) / 1e6;
const secs = us => (us / 1e6).toFixed(2);

const NUMBER = '(?:\\d+\\.?\\d*|\\.\\d+)f?';
const TIME = new RegExp(`^(?:([A-Za-z_]\\w*)|([+-]?${NUMBER}))((?:[+-]${NUMBER})*)$`);

/** Frames in `2.3` (seconds), "14f", "s1", "s1+2.3" or "s1+2.3-4f". `marks`: the frame each name stands for. */
function framesOf(value, fps, marks = null) {
  if (Number.isFinite(value)) return value * fps;
  const [, name, first = '', rest] = TIME.exec(typeof value === 'string' ? value.replace(/\s/g, '') : '') || [];
  if (rest === undefined || (name && !marks)) {
    throw new Error(`${JSON.stringify(value)} is no ${marks ? 'time: write seconds (2.3), frames ("14f") or a line ("s1+2.3", "s1+14f")'
      : 'length: write seconds (0.4) or frames ("12f")'}`);
  }
  if (name && !(name in marks)) throw new Error(`there is no line "${name}" (there is ${Object.keys(marks).join(', ')})`);
  return [...`${first}${rest}`.matchAll(/([+-]?)([\d.]+)(f?)/g)]
    .reduce((sum, [, sign, n, unit]) => sum + (sign === '-' ? -n : +n) * (unit ? 1 : fps), name ? marks[name] : 0);
}

/**
 * A sound file: its length, how loud it gets (1 = full scale) and the second at which its loudest 5 ms start.
 * Every channel counts as it is: in a mix to one channel, two sides that differ get louder or cancel out.
 */
function hear(file) {
  requireBinary('ffmpeg', 'measuring a sound');
  const read = (program, ...args) => execFileSync(program, ['-v', 'error', ...args], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  let raw, channels;
  try {
    channels = parseInt(read('ffprobe', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'default=nw=1:nk=1', file), 10);
    raw = read('ffmpeg', '-nostdin', '-i', file, '-map', '0:a:0', '-ar', '48000', '-f', 'f32le', '-');
  } catch { throw new Error('ffmpeg cannot read this file as a sound'); }
  const wave = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.length & ~3))), block = 240 * channels;
  let top = 0, most = -1, loudest = 0;
  for (let at = 0; at < wave.length; at += block) {
    let energy = 0;
    for (const v of wave.subarray(at, at + block)) { energy += v * v; top = Math.max(top, Math.abs(v)); }
    if (energy > most) { most = energy; loudest = at / channels / 48000; }
  }
  if (!top) throw new Error('the file is silent');
  return { seconds: probeAudioDuration(file), top, loudest };
}

/** A video or a still picture: its size and length. */
function see(file) {
  try { return probeMedia(file); } catch (error) {
    throw error.code === 'PROBE_FAILED' ? new Error('ffprobe finds no picture in this file: name a video, a PNG or a JPG') : error;
  }
}

const settle = x => 1 - (1 - Math.min(1, x)) ** 3;

/** One clip at one frame of the film: [scale, x, y], the middle of the clip in canvas pixels. */
function cameraAt(clip, frame, shakes, { fps, W, H }) {
  let scale = clip.scale, since = clip.from, x, y;
  if (clip.keys.length) {
    const next = clip.keys.findIndex(key => key[0] > frame);
    const b = clip.keys.at(next), a = next > 0 ? clip.keys[next - 1] : b;
    [scale, x, y] = [1, 2, 3].map(j => a[j] + (b[j] - a[j]) * (b === a ? 0 : (frame - a[0]) / (b[0] - a[0])));
  } else {
    // A punch jumps most of the way at once, settles in 6 frames, and the push goes on from there.
    for (const [at, to] of clip.punch) {
      if (frame < at) break;
      scale = to - (to - clip.scale) * 0.3 * (1 - settle((frame - at) / PUNCH_FRAMES));
      since = at;
    }
    scale += clip.push * (frame - since) / fps;
    [x, y] = clip.aim.map((aim, j) => aim + (clip.pos[j] - aim) * scale);
  }
  let grow = 1, dx = 0, dy = 0;
  for (const [at, px] of clip.shake ? shakes : []) {
    const t = frame - at;
    if (t < 0 || t >= SHAKE_FRAMES) continue;
    const k = px * Math.exp(-t / 3.6) * Math.min(1, (SHAKE_FRAMES - t) / 4);
    dx += k * Math.cos(2.3 * t + 0.4);
    dy += 1.2 * k * Math.sin(2.9 * t + 0.9);
    grow += k / 470;
  }
  return [scale * grow, W / 2 + (x - W / 2) * grow + dx, H / 2 + (y - H / 2) * grow + dy];
}

/**
 * The plan as a film on whole frames, with every fault that the plan has. Reads files, writes nothing, and knows of the
 * project only its canvas and frame rate: the same plan gives the same `hash`, whatever a person did in CapCut.
 */
function readFilm({ film: raw, abs }, { fps = 30, canvas_config: { width: W = 1080, height: H = 1920 } = {} }) {
  const us = frame => Math.round(frame * 1e6 / fps);
  const warnings = [], marks = Object.create(null), files = new Map();
  // One reason at many places is one fault: a line that got another name is missing at each time that counts from it.
  const faults = new Map();
  const fault = (where, why) => { faults.set(why, [...faults.get(why) || [], where]); return null; };
  const attempt = (where, read) => { try { return read(); } catch (error) { return fault(where, error.message); } };
  const frameAt = (where, value) => attempt(where, () => {
    const frame = Math.round(framesOf(value, fps, marks) + 1e-6);
    if (frame < 0) throw new Error(`${JSON.stringify(value)} is before the film starts`);
    return frame;
  });
  const span = (where, value = 0) => attempt(where, () => {
    const frames = framesOf(value, fps);
    if (frames < 0) throw new Error(`must be 0 or more, not ${JSON.stringify(value)}`);
    return frames;
  }) ?? 0;
  const number = (where, value, otherwise, min = -Infinity, max = Infinity, what = '') => (value === undefined ? otherwise
    : Number.isFinite(value) && value >= min && value <= max ? value
      : fault(where, `must be a number${max < Infinity ? ` from ${min} to ${max}` : min > -Infinity ? ` from ${min} up` : ''}${what}, not ${JSON.stringify(value)}`) ?? otherwise);
  const point = (where, value, otherwise) => (value === undefined ? otherwise : Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
    ? value : fault(where, 'must be [x, y] in canvas pixels') ?? otherwise);
  /** An object of the plan, with a fault for each key that does not exist. Anything else is null. */
  const object = (where, value, kind) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return fault(where, `must be an object with ${KEYS[kind].join(', ')}`);
    const extra = Object.keys(value).filter(key => !KEYS[kind].includes(key));
    if (extra.length) fault(where, `unknown key ${extra.map(key => `"${key}"`).join(', ')} (there is ${KEYS[kind].join(', ')})`);
    return value;
  };
  const list = (where, value = []) => (Array.isArray(value) ? value : fault(where, 'must be a list') ?? []);
  const rows = kind => list(kind, raw[kind]).flatMap((value, i) => {
    const label = value?.id || value?.name || (typeof value?.file === 'string' && path.basename(value.file));
    const where = `${kind}[${i}]${label ? ` (${label})` : ''}`, row = object(where, value, kind);
    return row ? [{ row, where }] : [];
  });
  /** A list such as [["s1+14f", 16], …]: a time and one or more numbers. */
  const timed = (where, value, shape) => list(where, value).flatMap((item, i) => {
    const right = Array.isArray(item) && item.length === shape.split(',').length && item.slice(1).every(Number.isFinite);
    const at = right ? frameAt(`${where}[${i}]`, item[0]) : fault(`${where}[${i}]`, `must be [${shape}]`);
    if (right && /scale/.test(shape)) number(`${where}[${i}] scale`, item[1], 1, MIN_SCALE, 10);
    return at === null ? [] : [[at, ...item.slice(1)]];
  }).sort((a, b) => a[0] - b[0]);
  const fileOf = (where, file, read) => attempt(where, () => {
    if (typeof file !== 'string' || !file) throw new Error('needs a "file"');
    const full = abs(file), key = `${read.name} ${full}`;
    if (!fs.existsSync(full)) throw new Error(`there is no file ${full}`);
    if (!files.has(key)) files.set(key, { path: full, ...read(full) });
    return files.get(key);
  });
  /** The clip volume for a change of `dB`, or for a peak at `dB` in a file whose loudest sample is `top`. */
  const volume = (where, dB, top = 1) => {
    const value = 10 ** (dB / 20) / top, over = 20 * Math.log10(value / MAX_VOLUME);
    return over <= 1e-9 ? r6(value)
      : fault(where, `the file is ${over.toFixed(1)} dB too quiet for this level: make it louder, or ask for ${(dB - over).toFixed(1)} dB at most`);
  };
  object('the plan', raw, 'plan');

  // ---- voice: a line starts `gap` after the line before it, on a whole frame
  const voice = [], next = frames => Math.max(0, Math.ceil(frames - 1e-3));
  /** A time for people: seconds, and the line it is in. */
  const say = frame => {
    const line = voice.filter(v => v.start <= frame && v.id in marks).at(-1);
    return `${(frame / fps).toFixed(2)} s${line ? ` (${line.id}+${Math.round(frame - line.start)}f)` : ''}`;
  };
  let free = 0;
  for (const { row, where } of rows('lines')) {
    const sound = fileOf(where, row.file, hear), gap = span(`${where} gap`, row.gap), lead = span(`${where} lead`, row.lead);
    if (sound && lead >= sound.seconds * fps) fault(`${where} lead`, `must be shorter than the file, which has ${sound.seconds.toFixed(2)} s`);
    const start = row.at === undefined ? next(Math.max(free, lead)) : frameAt(`${where} at`, row.at) ?? 0;
    if (typeof row.id !== 'string' || !/^[A-Za-z_]\w*$/.test(row.id) || row.id in marks || ['tail', 'end'].includes(row.id)) {
      fault(where, 'needs an "id" of letters and digits that no other line has (not "tail" or "end")');
    } else marks[row.id] = start;
    if (start < lead) fault(where, 'its file starts before the film does');
    const length = (sound?.seconds ?? 0) * fps - lead, spoken = voice.find(line => line.start + line.length > start && start + length > line.start);
    if (row.at !== undefined && spoken) fault(where, `starts at ${say(start)}, but line ${spoken.id} speaks until ${say(spoken.start + spoken.length)}`);
    free = Math.max(free, start + length + gap);
    voice.push({ id: row.id, sound, start, length, at: r6(us(start) / 1e6 - lead / fps), volume: volume(where, number(`${where} gain`, row.gain, 0)) });
  }
  if (!voice.length) fault('lines', 'the film needs at least one voice line');
  marks.tail = next(free);
  marks.end = marks.tail + Math.round(span('tail', raw.tail));
  // Without the length of every line, no later time is true: then only the rest of the plan is checked.
  const timesHold = voice.length > 0 && voice.every(line => line.sound);
  const misplaced = (where, why) => (timesHold ? fault(where, why) : null);

  // ---- picture: the main track has no gap, and the other tracks lie above it
  const shakes = timed('shakes', raw.shakes, 'time, pixels');
  const clips = rows('picture').map(({ row, where }) => {
    const media = fileOf(where, row.file, see), track = String(row.track ?? MAIN), pos = point(`${where} pos`, row.pos, [W / 2, H / 2]);
    if (!['string', 'undefined'].includes(typeof row.name)) fault(where, '"name" must be text');
    if (!['boolean', 'undefined'].includes(typeof row.shake)) fault(where, '"shake" must be true or false');
    // The copy in the project has the name of the folder too: face/take-1.mp4 is a face there, so it is one here.
    const face = isNamedFace({ desc: row.name, material_id: 0 }, new Map([[0, { path: (media?.path ?? String(row.file)).split(path.sep).slice(-2).join('__') }]]));
    if (!/^\p{L}/u.test(track)) fault(where, '"track" must be a name that starts with a letter');
    if (row.keys && CAMERA.some(key => key in row)) fault(where, `"keys" are the whole camera: leave out ${CAMERA.join(', ')}`);
    return { where, media, track, face, pos, name: row.name || `${face ? 'face' : track === MAIN ? 'scene' : 'graphics'}: ${path.parse(String(row.file)).name}`,
      from: frameAt(`${where} from`, row.from), to: row.to === undefined ? undefined : frameAt(`${where} to`, row.to),
      src: Math.round(number(`${where} src`, row.src, 0, 0) * 1e6), shake: row.shake !== false,
      scale: number(`${where} scale`, row.scale, 1, MIN_SCALE, 10), push: number(`${where} push`, row.push, 0, -0.5, 0.5, ' (the growth in one second: 0.02 is 2 %)'),
      punch: timed(`${where} punch`, row.punch, 'time, scale'),
      aim: face ? [pos[0], pos[1] - EYES * H] : pos, keys: timed(`${where} keys`, row.keys, 'time, scale, x, y') };
  });
  const tracks = [MAIN, ...new Set(clips.map(clip => clip.track).filter(track => track !== MAIN))];
  for (const track of tracks) {
    const line = clips.filter(clip => clip.track === track && clip.from !== null).sort((a, b) => a.from - b.from);
    let end = 0, before = null;
    const known = clips.every(clip => clip.track !== track || (clip.from !== null && clip.to !== null));
    const hole = to => { if (track === MAIN && known && to > end) misplaced('picture', `the main track is empty from ${say(end)} to ${say(to)}`); };
    for (const [i, clip] of line.entries()) {
      if (clip.to === undefined) {
        if (track !== MAIN) fault(clip.where, 'needs "to": only on the main track a clip runs to the next one');
        clip.to = track === MAIN && known ? line[i + 1]?.from ?? marks.end : null;
      }
      if (clip.to === null) continue;
      if (clip.to <= clip.from) { misplaced(clip.where, `starts at ${say(clip.from)}, but ends at ${say(clip.to)}`); continue; }
      if (clip.from < end) misplaced(clip.where, `starts at ${say(clip.from)}, but ${before.where} on the same track ends at ${say(end)}`);
      if (clip.to > marks.end) misplaced(clip.where, `ends at ${say(clip.to)}, but the film ends at ${say(marks.end)}`);
      hole(clip.from);
      end = Math.max(end, clip.to);
      before = clip;
      // A file is often a hair shorter than its place: up to one frame, the clip plays a hair slower.
      const need = us(clip.to) - us(clip.from), have = (clip.media?.duration ?? Infinity) - clip.src;
      if (need - have > us(1) + 1000) misplaced(clip.where, `needs ${secs(need)} s, but its file has ${secs(Math.max(0, have))} s from second ${secs(clip.src)} on`);
      Object.assign(clip, { at: us(clip.from), length: need, used: need - have > 1000 ? have : need });
      for (const [at] of clip.punch) if (at < clip.from || at >= clip.to) warnings.push(`${clip.where}: the punch at ${say(at)} is not inside the clip, so nobody sees it`);
    }
    hole(marks.end);
  }

  /** A sound that starts or ends inside a frame gets `frames`, the whole frames around it: see onWholeFrames. */
  const framed = sound => {
    const from = sound.at * fps, to = Math.min(from + (sound.seconds - (sound.src ?? 0)) * fps, marks.end);
    const fits = [from, to].every(frame => !(Math.abs(frame - Math.round(frame)) > 1e-4));    // 3 µs: a project counts in whole µs
    return fits ? sound : { ...sound, frames: [Math.floor(from + 1e-3), next(to)] };
  };
  for (const line of voice.filter(line => line.sound)) line.frames = framed({ ...line.sound, at: line.at }).frames;

  // ---- sound: the loudest moment of a sound lands on its time
  const sounds = rows('sounds').map(({ row, where }) => {
    const sound = fileOf(where, row.file, hear), at = frameAt(`${where} at`, row.at);
    if (at >= marks.end) misplaced(where, `is at ${say(at)}, but the film ends at ${say(marks.end)}`);
    const peak = Number.isFinite(row.peak) ? row.peak : fault(where, 'needs "peak": how loud it gets, in dB (-18 is quiet, -6 is loud)');
    const start = at / fps - (sound?.loudest ?? 0);
    return framed({ ...sound, at: r6(Math.max(0, start)), src: r6(Math.max(0, -start)), volume: sound && peak !== null ? volume(where, peak, sound.top) : null });
  }).sort((a, b) => a.at - b.at);
  const bed = raw.music === undefined ? null : object('music', raw.music, 'music');
  const music = bed && framed({ ...fileOf('music', bed.file, hear), at: 0, volume: volume('music', number('music gain', bed.gain, 0)) });
  if (music?.seconds < (marks.end - 1) / fps) warnings.push(`the music ends at ${music.seconds.toFixed(2)} s, but the film ends at ${say(marks.end)}`);

  // ---- captions: the cues of `captions --cues`, and their times can count from a line
  const words = raw.captions === undefined ? null : object('captions', raw.captions, 'captions');
  let language = words?.language;
  const cues = words && attempt('captions', () => {
    const read = typeof words.cues === 'string' ? readJson(abs(words.cues)) : words.cues, own = Array.isArray(read);
    language ??= read?.language;
    return validateCaptionCues((own ? read : read?.cues ?? []).flatMap((cue, i) => {
      const where = `captions, cue ${cue?.id ?? i + 1} "${cue?.text}"`;
      if (own) object(where, cue, 'cue');                                       // a file that `captions` wrote has more keys
      const [start, end] = ['start', 'end'].map(key => frameAt(`${where} ${key}`, cue?.[key]));
      return start === null || end === null ? [] : [{ ...cue, start: timesHold ? us(start) / 1e6 : i, end: timesHold ? us(end) / 1e6 : i + 1 }];
    }), timesHold ? us(marks.end) / 1e6 : Infinity);
  });
  if (!['string', 'undefined'].includes(typeof language)) fault('captions', '"language" must be text, such as "en" or "ar"');
  const pauses = list('pauses', raw.pauses).map((at, i) => (frameAt(`pauses[${i}]`, at) ?? 0) / fps);

  if (!faults.size) {
    for (const clip of clips) {
      const last = clip.to - clip.from - 1, camera = Array.from({ length: last + 1 }, (_, i) => cameraAt(clip, clip.from + i, shakes, { fps, W, H }));
      const gone = camera.findIndex(([scale]) => scale < MIN_SCALE);
      if (gone >= 0) fault(clip.where, `the picture shrinks to nothing at ${say(clip.from + gone)}: its "push" and the "shakes" take too much away`);
      // A key only where the movement changes: between two keys it goes straight on. A picture that never moves has none.
      const turns = [...camera.keys()].filter(i => i === 0 || i === last || camera[i].some((v, j) => Math.abs(camera[i - 1][j] - 2 * v + camera[i + 1][j]) > 1e-7));
      const still = turns.length < 3 && camera[0].every((v, j) => Math.abs(v - camera[last][j]) < 1e-7);
      clip.camera = (still ? [0] : turns).map(i => ({ t: r6((clip.src + (us(clip.from + i) - clip.at) * clip.used / clip.length) / 1e6),
        v: [r6(camera[i][0]), r6(camera[i][0]), r6(camera[i][1] / (W / 2) - 1), r6(1 - camera[i][2] / (H / 2))] }));
    }
  }
  const stamps = [...files.values()].map(file => { const { size, mtimeMs } = fs.statSync(file.path); return [file.path, size, mtimeMs]; });
  const film = { end: us(marks.end), tracks, clips, voice, music, sounds, cues, language };
  return { ...film, faults, fault, warnings, pauses, hash: sha256(JSON.stringify([film, W, H, stamps])).slice(0, 24),
    table: { lines: voice.map(({ id, start, length }) => ({ id, start: start / fps, seconds: length / fps })), sounds: sounds.length, captions: cues?.length || 0,
      tracks: Object.fromEntries(tracks.map(track => [track, clips.filter(clip => clip.track === track).length])), end: marks.end / fps } };
}

/** What CapCut attaches to a clip by itself. Any other kind is a transition, an animation, an effect, a mask or a fade. */
const PLAIN = ['speeds', 'placeholder_infos', 'canvases', 'sound_channel_mappings', 'material_colors', 'vocal_separations', 'loudnesses', 'beats'];

/** How every clip looks: what a person can change on it in CapCut. Pictures and sounds have a file, captions have a text. */
function looksOf(doc) {
  const materials = materialIndex(doc);
  return Object.fromEntries(allSegments(doc).map(({ track: { type }, segment: s }) => {
    const { path: file = '', font_size: size, text_color: color } = materials.get(s.material_id)?.value || {}, text = textOf(s, materials);
    const kinds = (s.extra_material_refs || []).map(id => materials.get(id)?.kind), keys = (s.common_keyframes || []).flatMap(({ keyframe_list: list }) => list || []);
    return [s.id, { type, name: text === undefined ? s.desc : `"${text}"`, file: path.basename(file), text, style: text && `${size} ${color}`,
      start: s.target_timerange.start, length: s.target_timerange.duration, src: s.source_timerange?.start ?? 0, volume: s.volume,
      scale: s.clip?.scale?.x, x: s.clip?.transform?.x, y: s.clip?.transform?.y, angle: s.clip?.rotation, opacity: s.clip?.alpha,
      keys: keys.reduce((sum, { values }) => sum + 1 + (values?.[0] || 0), 0), effects: kinds.filter(kind => kind && !PLAIN.includes(kind)).sort().join() }];
  }));
}

/**
 * The clips that somebody changed since the last build (`last` and `now` are their looks) and that the new film, `next`, does
 * not have as they are now. CapCut's own save is no change: it moves a time by less than one frame (a sound goes up to the
 * next one) and keeps every other value. It drops the sound fade of a picture, but no picture of a film has one.
 * Measured on 103 projects with 21,000 clips.
 */
function lostEdits(last, now, next, frame) {
  const same = (key, a, b) => (typeof a !== 'number' ? a === b : Math.abs(a - b) < (['start', 'length', 'src'].includes(key) ? frame : 1e-4));
  const named = (looks, name) => Object.values(looks).filter(look => look.name === name);
  return Object.entries(last).flatMap(([id, was]) => {
    const is = now[id], again = named(next, (is || was).name);
    const keys = is ? Object.keys(is).filter(key => key !== 'name' && !same(key, was[key], is[key])) : ['deleted'];
    const kept = is ? again.some(look => keys.every(key => same(key, look[key], is[key]))) : again.length < named(last, was.name).length;
    return !keys.length || kept || !(id in next || again.length) ? [] : [`${was.name} at ${secs(was.start)} s (${keys.join(', ')})`];
  });
}

/**
 * The film as operations on this project, or one error with every fault. `last`: the looks of the clips that the last build
 * placed. They go out; `theirs`, the clips of a person, stay, so they must not be in the way.
 */
function compileFilm(film, doc, { last, looks, theirs, frame, lastRound, projectDir }) {
  const { fault, faults, clips } = film, own = new Set(Object.keys(last));
  const endOf = ({ segment: { target_timerange: range } }) => range.start + range.duration;
  for (const { where, media, face } of clips.filter(clip => clip.media)) {
    const canvas = [doc.canvas_config?.width, doc.canvas_config?.height];
    try { assertOrigin({ file: media.path, ...media, canvas, label: 'the picture', projectDir, generated: !face }); }
    catch ({ code, message }) { fault(where, ORIGIN_FAULTS[code] || message); }
  }
  for (const entry of theirs.filter(({ track }) => track.type === 'video')) {
    const { track, segment } = entry, start = segment.target_timerange.start;
    const hit = clips.find(clip => clip.track === track.name && clip.at < endOf(entry) && start < clip.at + clip.length);
    if (hit) fault(hit.where, `the clip "${segment.desc || segment.id}" lies in its place (track "${track.name}", ${secs(start)} to ${secs(endOf(entry))} s) and is `
      + 'not from this plan: delete that clip, or move it to another track');
  }
  // Somebody cut a sound of the plan: one piece is a new clip, so it would stay and play with the whole sound. Such a piece has
  // words that the clip of the plan had, and no longer has. Where it lies now says nothing: a pause can be cut out, or put in.
  const end = look => look.src + look.length;
  for (const { track, segment } of theirs) {
    const piece = looks[segment.id], whole = Object.entries(last).find(([id, was]) => was.type === 'audio' && was.file === piece.file
      && piece.length < was.length - frame && piece.src < end(was) - frame && end(piece) > was.src + frame
      && !(looks[id] && piece.src > looks[id].src - frame && end(piece) < end(looks[id]) + frame))?.[1];
    if (whole) fault(`track "${track.name}"`, `the clip at ${secs(piece.start)} s was cut off "${whole.name}" of this plan and would play twice: delete that clip`);
  }
  const layer = film.cues && theirs.find(({ track }) => isCaptionTrack(doc, track));
  if (layer) fault('captions', `track "${layer.track.name}" has captions that are not from this plan: delete them in CapCut, or leave "captions" out of the plan`);

  // A picture track stays where it is. Every other track without a clip of a person goes out with the clips of the last build.
  const goes = ({ type, name, segments = [] }) => segments.every(segment => own.has(segment.id))
    && (type !== 'video' || (segments.length > 0 && !film.tracks.includes(name)));
  const operations = [...own].map(id => ({ op: 'segment.remove', selector: { id }, optional: true }));
  for (let index = doc.tracks.length; index--;) if (goes(doc.tracks[index])) operations.push({ op: 'track.remove', index });
  const tracks = doc.tracks.filter(track => !goes(track)).map(({ type, name }) => (type === 'video' ? name : null)), depth = {};
  const main = tracks.findIndex(name => name !== null);                   // CapCut's own first track, which stays empty
  let below = main;
  for (const name of film.tracks) {
    let index = tracks.indexOf(name);
    if (index >= 0 && index < below) fault('picture', `track "${name}" lies above another track in the plan, but below it in the project: give it a new name`);
    if (index < 0) {
      tracks.splice(index = below + 1, 0, name);
      operations.push({ op: 'track.clone', from: { index: main }, at: index, set: { name, flag: 2, attribute: 0, is_default_name: false } });
    }
    below = depth[name] = index;
  }
  if (faults.size) {
    const rows = [...faults].map(([why, at]) => `\n  ${at.slice(0, 3).join(', ')}${at.length > 3 ? ` and ${at.length - 3} more` : ''}: ${why.replace(/\n/g, '\n  ')}`);
    throw new CapcutError(`The film plan has ${rows.length} fault${rows.length > 1 ? 's' : ''}. Nothing was written.${rows.join('')}`, { code: 'PLAN_INVALID', exitCode: 2 });
  }

  // A clip of the plan keeps its id from build to build, so a diff shows what really moved. The copy that a person made of
  // one still holds the old material and track: then the ids start a new round.
  const materials = new Set(allSegments(doc).filter(({ segment }) => own.has(segment.id)).map(({ segment }) => segment.material_id));
  const round = lastRound + (theirs.some(({ track, segment }) => materials.has(segment.material_id) || track.segments.some(s => own.has(s.id))) ? 1 : 0);
  const uses = new Map();
  const seed = key => { uses.set(key, (uses.get(key) || 0) + 1); return seededId(`film:${round}`, `${key}:${uses.get(key)}`); };
  for (const { track, name, media, face, at, length, src, used, camera } of clips) {
    const id = seed(`${track}:${name}`), [scale, , x, y] = camera[0].v;
    operations.push({ op: 'clip.add', id, __seed: id, track, media: media.path, width: media.width, height: media.height, mediaDuration: media.duration, at: at / 1e6,
      duration: length / 1e6, src: src / 1e6, srcDur: used / 1e6, volume: 0, desc: name, localize: true, generated: !face },
    { op: 'segment.patch', selector: { id }, set: { render_index: depth[track] * 10, clip: { scale: { x: scale, y: scale }, transform: { x, y } } } });
    if (camera.length > 1) operations.push({ op: 'keyframe.scale', id, __seed: id, path: camera, ease: false });
  }
  const place = (track, key, { path: file, at, src = 0, seconds, volume, frames }, more) => operations.push({ op: 'sfx.place', __seed: seed(key), track, file, volume, ...more,
    cues: [{ at, src, dur: Math.min(seconds - src, film.end / 1e6 - at) }], __frames: frames });
  for (const { id, sound, at, volume, frames } of film.voice) place('Voice', `voice:${id}`, { ...sound, at, volume, frames }, { desc: `voice: ${id}` });
  if (film.music) place('Music', 'music', film.music, { desc: `music: ${path.basename(film.music.path)}`, fadeOut: film.music.seconds > film.end / 1e6 ? FADE_S : 0 });
  for (const sound of film.sounds) place('Sound', `sound:${path.basename(sound.path)}`, sound, { fadeOut: FADE_S });
  if (film.cues) operations.push({ op: 'captions', __seed: seed('captions'), cues: film.cues, ...(film.language ? { language: film.language } : {}) });
  operations.push({ op: 'timeline.set', durationUs: Math.max(film.end, ...theirs.map(endOf)), exportRange: null });
  return { operations, round };
}

/**
 * CapCut needs premultiplied alpha. The file of the plan stays as it is, also when it lies in the project folder: the film
 * gets a converted copy. Its name says from which file, as that is now, so a second build finds it.
 */
function overlayCopies(projectDir, clips) {
  const folder = managedFile(projectDir, LOCAL_MEDIA_DIR);
  const files = [...new Set(clips.map(clip => clip.media.path))].filter(file => /\.(mov|mxf)$/i.test(file) && isAlphaProres(file));
  return new Map(files.map(file => {
    const { size, mtimeMs } = fs.statSync(file), base = sanitizeName(path.basename(file));
    const copy = path.join(folder, `${sha256(`${file}:${size}:${mtimeMs}`).slice(0, 8)}__${base}`), half = path.join(folder, `half-${base}`);
    if (!fs.existsSync(copy)) {
      fs.mkdirSync(folder, { recursive: true });
      fs.rmSync(half, { force: true });              // from a build that was stopped here
      cloneOrCopy(file, half);
      premultiplyFile(half);
      fs.renameSync(half, copy);
    }
    return [file, copy];
  }));
}

/**
 * CapCut starts and ends every sound on a whole frame. When it opens a project, it moves both times up to the next frame and then
 * stretches the sound over its new length: a click gets soft and comes up to a frame late, and a sound that runs stops too early,
 * with a click. Measured on the same film, exported before and after this. So a sound that does not fit plays from a copy in
 * `folder`, with silence before and behind it up to whole frames. Its own end fades in the copy, where the clip ends on silence.
 */
function onWholeFrames(operations, fps, folder) {
  const samples = seconds => Math.max(0, Math.round(seconds * 48000)), time = frame => Math.round((frame * 1e6) / fps) / 1e6;
  for (const [i, op] of operations.entries()) {
    if (!op.__frames) continue;
    const [first, last] = op.__frames, [{ at, src, dur }] = op.cues, all = Math.ceil(((last - first) * 48000) / fps), fade = Math.min(op.fadeOut || 0, dur);
    const copy = path.join(folder, String(i), `${path.parse(op.file).name}.wav`);                     // the clip in CapCut keeps its name
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', op.file, '-map', '0:a:0', '-af', ['aresample=48000', `atrim=start_sample=${samples(src)}:end_sample=${samples(src + dur)}`,
      'asetpts=PTS-STARTPTS', ...(fade ? [`afade=t=out:st=${(dur - fade).toFixed(6)}:d=${fade.toFixed(6)}`] : []), `adelay=${samples(at - first / fps)}S:all=1`, `apad=whole_len=${all}`,
      `atrim=end_sample=${all}`].join(), '-c:a', 'pcm_s24le', copy], { stdio: ['ignore', 'ignore', 'pipe'] });
    Object.assign(op, { desc: op.desc || `sfx:file:${path.basename(op.file)}`, file: copy, fadeOut: 0, cues: [{ at: time(first), src: 0, dur: time(last) - time(first) }] });
    delete op.__frames;
  }
}

/** Read the plan, and write the film and its record in one transaction. The same shape of result as `runBuild`; a dry run has no gate. */
export function buildFilm(projectDir, plan, { dryRun = false, force = false, forceRunning = false, backup = true, record = true } = {}) {
  // Now, and not only in the write: to read the files of a film takes half a minute.
  if (!dryRun) assertCapcutClosed({ forceRunning: forceRunning || isStageDir(projectDir), project: projectDir });
  const profileFile = plan.abs(plan.film.profile), style = plan.film.style || null, profile = applyStyle(loadProfile({ file: profileFile }), style);
  const stateFile = path.join(projectDir, BUILD_STATE_RELATIVE), state = fs.existsSync(stateFile) ? readJson(stateFile) : {};
  const { doc, groups } = loadWorkingDoc(projectDir), was = stableJson(groups.map(group => group.doc));
  const last = state.film?.clips || {}, looks = looksOf(doc), theirs = allSegments(doc).filter(({ segment }) => !(segment.id in last));
  const film = readFilm(plan, doc), { hash, warnings, pauses } = film;
  const recordOf = next => stableJson({ ...next, profile: profileFile, style, pauses });
  const judge = built => foldBuildStages(gateReport(built, { projectDir, profile }), []);   // its check of pauses needs a picture with sound
  const placed = Object.keys(last), gone = placed.filter(id => !(id in looks));
  const upToDate = !film.faults.size && !force && state.film && state.hash === hash && gone.length < placed.length;
  if (upToDate && !dryRun) {
    // These three only change what the gate allows, and export reads them here: no reason to build again.
    if (stableJson([state.profile, state.style, state.pauses]) !== stableJson([profileFile, style, pauses])) fs.writeFileSync(stateFile, recordOf(state));
    return { upToDate: true, hash, gate: judge(doc), skipped: [], warnings, ...(gone.length ? { missingOutputs: gone,
      note: `${gone.length} of ${placed.length} clips of this plan are gone from the project (deleted in CapCut?) and stay away; `
        + '`build --force` places the whole plan again.' } : {}) };
  }
  const frame = 1e6 / (doc.fps || 30) - 500;                                // a hair less: a person who moves a clip by one frame did change it
  const others = theirs.map(({ track, segment: { id } }) => ({ track: track.name || track.type, start: looks[id].start / 1e6, end: (looks[id].start + looks[id].length) / 1e6 }));
  const result = { dryRun, hash, stages: { film: { ...film.table, others } }, skipped: [], warnings };
  if (upToDate) return result;                                              // a dry run: the real build would write nothing
  const { operations, round } = compileFilm(film, doc, { last, looks, theirs, frame, lastRound: state.film?.round || 0, projectDir });
  const copies = dryRun ? new Map() : overlayCopies(projectDir, film.clips);
  for (const op of operations.filter(({ media }) => copies.has(media))) Object.assign(op, { __sourceMedia: op.media, media: copies.get(op.media) });
  const sounds = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-sounds-'));
  try {
    if (!dryRun) onWholeFrames(operations, doc.fps || 30, sounds);
    applySpec(projectDir, { version: 1, name: 'build-film', operations }, { dryRun, forceRunning, backup, label: 'build-film',
      check: now => {
        if (stableJson(now.map(group => group.doc)) === was) return;
        throw new CapcutError('The project changed while build read the files of the plan. Nothing was written: run the same command again.',
          { code: 'PROJECT_CHANGED', exitCode: 2 });
      },
      // In the same write: a film without its record would be the work of a person for each later build.
      extraWrites: ({ working }) => {
        const next = looksOf(shownDoc(working));
        for (const { segment } of theirs) delete next[segment.id];
        const lost = lostEdits(last, looks, next, frame);
        if (lost.length) warnings.push(`changed since the last build, but the plan places these clips again as it says: ${lost.slice(0, 8).join('; ')}${
          lost.length > 8 ? `; and ${lost.length - 8} more` : ''}. To keep a change, write it into the plan`);
        return [{ file: stateFile, data: recordOf({ version: 1, hash, at: new Date().toISOString(), skipped: [], film: { round, clips: next } }) }];
      } });
  } finally { fs.rmSync(sounds, { recursive: true, force: true }); }
  if (dryRun) return result;
  const gate = judge(loadWorkingDoc(projectDir).doc);
  if (record) writeGateRecord(projectDir, gate);
  return { ...result, gate };
}

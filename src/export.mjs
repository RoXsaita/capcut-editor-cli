import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CapcutError, BUILD_STATE_RELATIVE, DEFAULT_ROOT, activeStage, allSegments, loadWorkingDoc } from './core.mjs';
import { reviewContentRange } from './review.mjs';
import { pythonForTool } from './python.mjs';
import { buildProblem, closeOwnCapcut, exportProblems, inCapcut, keepAwake, macReady, openCapcut, processStart, withExportTurn } from './export-guard.mjs';
import { STATE_DIR, awakeNow, bridge, bridgeBinary, ending, frontApp, nextStep, runAside, stop, tookFront } from './native.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const fail = message => { throw new CapcutError(message, { exitCode: 2 }); };
const r3 = n => Math.round(n * 1000) / 1000;
// The export may differ from the edit by this much (container rounding, the last frame).
const DURATION_TOLERANCE_S = 0.15;
async function run(command, args, timeoutMs = 60000) {
  const { error, status, stdout, stderr } = await runAside(command, args, { timeoutMs });
  if (error || status !== 0) fail(error?.message || stderr.trim() || `${command} failed`);
  return stdout.trim();
}
/** Milliseconds per step of an export, in the order they ran. */
function stopwatch() {
  const from = performance.now(), ms = {};
  let at = from;
  return { ms, lap(name) { const now = performance.now(); ms[name] = Math.round((ms[name] || 0) + now - at); at = now; },
    done(name) { this.lap(name); ms.total = Math.round(performance.now() - from); } };
}
export function checkExport(probe, expectedDuration, staged = null) {
  const duration = Number(probe?.format?.duration);
  const video = probe?.streams?.some(s => s.codec_type === 'video');
  if (!Number.isFinite(expectedDuration) || expectedDuration <= 0 || !video || !Number.isFinite(duration)
      || Math.abs(duration - expectedDuration) > DURATION_TOLERANCE_S) {
    const what = !video ? 'has no video stream'
      : !Number.isFinite(duration) ? 'has no readable duration'
        : `is ${r3(duration)}s, the edit is ${r3(expectedDuration)}s`;
    stop('EXPORT_DURATION_MISMATCH', `exported video does not match the timeline: it ${what}. `
      + (duration > expectedDuration
        ? 'A longer export usually means parked or overhanging clips past the edit (Preset 3 leftovers, a clip running past the ender): remove them, then timeline.set the duration. '
        : 'A shorter one usually means a selected export range: clear it with timeline.set {"exportRange": null}, and export again. ')
      + (staged ? `The film is kept at ${staged}.` : ''),
    { expected: expectedDuration, actual: Number.isFinite(duration) ? duration : null, staged });
  }
  return duration;
}

/**
 * The parts of an MP4 say how long each one is. A film that is still written, or that lost its end, is shorter
 * than they say, and ffprobe has no word for it: it gives the whole length, also when the sound is gone.
 */
function assertWhole(file) {
  const film = fs.openSync(file, 'r'), { size } = fs.fstatSync(film), head = Buffer.alloc(16);
  let at = 0;
  try {
    while (at < size) {
      fs.readSync(film, head.fill(0), 0, 16, at);
      const said = head.readUInt32BE(0), pictures = head.toString('latin1', 4, 8) === 'mdat';
      // 0 = to the end of the file. The part with the index has it too, while it is written.
      const length = said === 1 ? Number(head.readBigUInt64BE(8)) : said || (pictures ? size - at : 0);
      if (length < 8) break;
      at += length;
    }
  } finally { fs.closeSync(film); }
  if (at !== size) fail(`${file} has ${size} bytes, and its parts say ${at}.`);
}
const ffprobeJson = async file => {
  assertWhole(file);
  return JSON.parse(await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
};
const fileSize = file => (fs.existsSync(file) ? fs.statSync(file).size : 0);

/** A new file for what CapCut shows. It can hold names of projects: only its owner may read it, and the newest 20 are kept. */
function lookFile() {
  const dir = path.join(STATE_DIR(), 'looks');
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir).filter(name => name.endsWith('.txt')).sort().slice(0, -19)) fs.rmSync(path.join(dir, old), { force: true });
  return path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
}
/** What CapCut shows right now: the names of its windows, and all of it in a file. It explains an error, so it is never one itself. */
async function lookAtCapcut() {
  try {
    const said = await bridge(['look'], { timeoutMs: 20000 }), screen = lookFile();
    fs.writeFileSync(screen, said, { mode: 0o600 });
    const windows = [...said.matchAll(/^AX(?:Window|Sheet|Dialog)(?: \[(.*?)\])?/gm)].slice(0, 4).map(([, label]) => label || 'untitled window');
    return { shows: `CapCut shows: ${windows.join(', ') || 'no window'}`, screen };
  } catch (error) { return { shows: `CapCut did not say what it shows (${error.message})` }; }
}

/**
 * Wait for CapCut to finish the staged export. The file grows under its name while CapCut renders, and
 * nobody can read it before its end: the same size on three looks in a row, then a probe. One that
 * cannot read the file yet (ffprobe or JSON failure) keeps waiting; a file that probes cleanly at the
 * wrong length refuses at once (EXPORT_DURATION_MISMATCH) — it will not change by waiting. A CapCut
 * that is gone (`alive`) will not finish it either: that is known at once, not after ten minutes.
 * The file is there in the first second of a render: without a byte after `startMs` nothing is rendered
 * (EXPORT_NO_FILE). EXPORT_TIMEOUT is for a file that never settles or never probes. Both say what CapCut
 * shows (`look`).
 */
export async function waitForStagedExport(staged, expected, {
  probe = ffprobeJson, size = fileSize, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = awakeNow, timeoutMs = 600000, startMs = 90000, intervalMs = 250, alive = () => true, look = lookAtCapcut,
} = {}) {
  const began = now();
  let priorSize = -1, stable = 0, came = false, why = '';
  while (now() - began < (came ? timeoutMs : startMs)) {
    await sleep(intervalMs);
    const running = alive(), bytes = size(staged);
    came ||= bytes > 0;
    stable = bytes > 0 && bytes === priorSize ? stable + 1 : 0; priorSize = bytes;
    let probed = null;
    if (stable >= 2) try { probed = await probe(staged); } catch (error) { why = ` (${error.message.trim()})`; }        // not whole yet
    if (probed) { checkExport(probed, expected, staged); return probed; }
    if (!running && (!bytes || stable >= 2)) stop('EXPORT_APP_CLOSED', 'CapCut closed before it had written the whole video. Export again.', { staged, expected });
  }
  const { shows, screen } = await look();
  if (!came) stop('EXPORT_NO_FILE', `CapCut wrote no video within ${Math.round(startMs / 1000)} s. ${shows}. Export again. If it says this twice, open the project in CapCut and export it once by hand.`, { staged, expected, screen });
  return stop('EXPORT_TIMEOUT', `CapCut had not finished the video after ${Math.round(timeoutMs / 60000)} minutes${why}. ${shows}. An existing output is untouched. Export again.`, { staged, expected, screen });
}

/**
 * Clips that end past the edit. CapCut exports to the end of the draft, so a parked parts bin
 * (the Preset 3 leftover) or a clip overhanging the ender ships as a dead tail.
 */
export function tailPastContent(doc, expectedSeconds, { toleranceS = DURATION_TOLERANCE_S } = {}) {
  const limitUs = Math.round((expectedSeconds + toleranceS) * 1e6);
  const segments = allSegments(doc || {}).filter(({ segment }) => {
    const t = segment.target_timerange;
    return t && Number.isFinite(t.start) && Number.isFinite(t.duration) && t.start + t.duration > limitUs;
  }).map(({ track, trackIndex, segment }) => ({
    id: segment.id, track: track.name || `#${trackIndex}`, desc: segment.desc || null,
    start: r3(segment.target_timerange.start / 1e6), end: r3((segment.target_timerange.start + segment.target_timerange.duration) / 1e6),
  }));
  const declared = Number.isFinite(doc?.duration) ? doc.duration : 0;
  const lastEnd = Math.max(declared, ...allSegments(doc || {}).map(({ segment }) =>
    (segment.target_timerange?.start || 0) + (segment.target_timerange?.duration || 0)));
  return { past: lastEnd > limitUs, draftEnd: r3(lastEnd / 1e6), expected: expectedSeconds, segments };
}

export function assertNoTailPastContent(doc, expectedSeconds) {
  const tail = tailPastContent(doc, expectedSeconds);
  if (!tail.past) return tail;
  const list = tail.segments.slice(0, 8).map(s => `${s.id} on ${s.track} (${s.start}–${s.end}s)`).join(', ');
  return stop('EXPORT_TAIL_PAST_CONTENT', `the draft runs to ${tail.draftEnd}s but the edit ends at ${expectedSeconds}s, `
    + `and CapCut would export the tail. ${tail.segments.length ? `Past the end: ${list}${tail.segments.length > 8 ? ', …' : ''}. ` : ''}`
    + 'Remove them (a spec with track.remove {"name": TRACK, "all": true} or segment.remove), then '
    + `timeline.set {"duration": ${expectedSeconds}}, and export again.`, tail);
}

/** Read the build record (profile file, style) the final gate should judge with. */
function readBuildState(projectDir) {
  try { return JSON.parse(fs.readFileSync(path.join(projectDir, BUILD_STATE_RELATIVE), 'utf8')); } catch { return {}; }
}
export async function exportGrid(media, out, times) {
  const python = pythonForTool('export_grid.py');
  return JSON.parse(await run(python.executable, [path.join(HERE, '..', 'tools', 'export_grid.py'),
    '--media', path.resolve(media), '--out', path.resolve(out), ...(times ? ['--times', String(times)] : [])], 180000));
}
/**
 * X-ray the published export: every frame and sample measured, verdicts against the draft.
 * A FAIL verdict is the X-ray's finding, not an export failure, so its exit 1 is reported
 * back in the result rather than thrown; only exit 2 (the tool could not run) throws.
 */
export async function exportXray(video, projectDir, outDir, { speech = false } = {}) {
  const python = pythonForTool('xray.py');
  const argv = [path.join(HERE, '..', 'tools', 'xray.py'), 'scan', path.resolve(video),
    '--project', projectDir, '--json', ...(outDir ? ['--out', path.resolve(outDir)] : []), ...(speech ? ['--speech'] : [])];
  const result = await runAside(python.executable, argv, { timeoutMs: 900000 });
  let report = null;
  try { report = JSON.parse(result.stdout); } catch { /* Python ends with 1 for an error too, and then there is none */ }
  if (!report || result.error || ![0, 1].includes(result.status)) {
    stop('EXPORT_XRAY_FAILED', result.error?.message || result.stderr.trim().split('\n').pop() || `it ended with ${result.signal || result.status}`);
  }
  const count = verdict => report.verdicts.filter(v => v.verdict === verdict).length;
  return { dir: report.out, score: report.score, sheets: report.sheets,
    fail: count('FAIL'), unknown: count('UNKNOWN'), note: count('NOTE'), notChecked: count('NOT CHECKED'), pass: count('PASS') };
}
/**
 * Drive CapCut's own export. Every step of the bridge looks for its result and repeats itself when
 * a click or key was lost, and it never starts the same export twice, so nothing is retried here.
 * What CapCut showed when a step failed is kept as a text file, named in the error.
 * The name that is typed says that nobody has checked the film yet: whatever ends an export in the
 * middle, no file is left that looks final.
 */
export async function stageNative(folder, { drive = bridge, run } = {}) {
  const stage = `capcutctl-unchecked-${randomBytes(8).toString('hex')}`, screen = lookFile();
  let said;
  try { said = await drive(['export', folder, stage, '--dump', screen], { run }); }
  catch (error) {
    if (fs.existsSync(screen)) { fs.chmodSync(screen, 0o600); error.details = { ...error.details, screen }; }
    if (nextStep(error.code)) error.message += `. ${nextStep(error.code)}`;
    throw error;
  }
  const { output, steps = {}, quiet = null } = JSON.parse(said);
  if (!path.isAbsolute(String(output)) || path.basename(output) !== `${stage}.mp4`) {
    stop('EXPORT_BAD_STAGE_PATH', `CapCut names ${output} as its output, not ${stage}.mp4. Nothing was published. Export again.`);
  }
  return { staged: output, steps, quiet };
}

/** Remove the unfinished files that an export of this tool left in `dir` when it was killed, once they are a day old. */
function sweep(dir, ours) {
  try {
    for (const name of fs.readdirSync(dir).filter(name => ours.test(name))) {
      const file = path.join(dir, name);
      if (Date.now() - fs.statSync(file).mtimeMs > 86_400_000) fs.unlinkSync(file);
    }
  } catch { /* a folder that cannot be listed keeps them */ }
}
/** A 720-wide copy under 18 MB next to the export, small enough to send for review. */
export async function reviewCopy(video, duration) {
  const out = video.replace(/\.mp4$/i, '-720p.mp4');
  const rate = Math.max(200, Math.min(2500, Math.floor(18 * 8000 / Math.max(1, duration)) - 128));
  await run('ffmpeg', ['-v', 'error', '-y', '-i', video, '-vf', 'scale=720:-2', '-c:v', 'libx264', '-preset', 'fast', '-b:v', `${rate}k`,
    '-maxrate', `${rate}k`, '-bufsize', `${rate}k`, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], 600000);
  return out;
}
/** What the rulebook's checks say about a film: id → answer. `wanted` picks the checks, `about` is for askChecks. */
async function askRulebook(args, wanted, about) {
  if (args.noRulebook) return new Map();
  try {
    const { askChecks, loadRulebook } = await import('./rulebook.mjs');
    return await askChecks((loadRulebook({ file: args.rulebook || null })?.checks || []).filter(wanted), about);
  } catch (error) { return new Map([['rulebook', { ok: false, notRun: true, message: error.message }]]); }
}
const refusals = answers => [...answers].filter(([, answer]) => !answer.ok).map(([id, answer]) => ({ id, ...answer }));

/**
 * Keep a refused export as NAME.BLOCKED.mp4 to look at, never under the name that was asked for. A
 * check that says no gives the same answer for a second export; one that could not run says nothing
 * about the film, so the two have their own codes.
 */
export function blockExport(temp, out, failures, done = () => {}) {
  if (!failures.length) return;
  const blocked = out.replace(/\.mp4$/i, '.BLOCKED.mp4');
  fs.renameSync(temp, blocked);
  done();
  const no = failures.filter(f => !f.notRun), kept = `The file is kept as ${blocked}; ${out} was not written.`;
  const why = (no.length ? no : failures).map(f => `${f.id}: ${f.message}`).join(' | ');
  if (no.length) stop('EXPORT_BLOCKED', `${why} ${kept} Do not export again: the same edit gives the same answer. Fix the edit first.`, { blocked, failures });
  stop('EXPORT_CHECK_FAILED', `${why} ${kept} The check could not judge the film. Repair the check, then export again.`, { blocked, failures });
}

/**
 * A Mac that was locked, or a laptop that was closed, before CapCut had started to render loses
 * nothing: run `once` again, which waits for the screen first. After `deadline` it is an error.
 */
export async function againAfterLock(once, { deadline, now = awakeNow }) {
  for (;;) {
    try { return await once(); }
    catch (error) { if (error.code !== 'EXPORT_SESSION_LOCKED' || now() >= deadline) throw error; }
  }
}

export async function exportProject(projectDir, args) {
  if (!args.out || path.extname(args.out).toLowerCase() !== '.mp4') fail('export requires --out FILE.mp4');
  const out = path.resolve(args.out), temp = path.join(path.dirname(out), `.capcutctl-${randomUUID()}.mp4`);
  if (fs.existsSync(out) && !args.overwrite) stop('EXPORT_EXISTS', 'use --overwrite to replace the requested output');
  const wait = args.wait == null ? 900 : Number(args.wait);
  if (!Number.isFinite(wait) || wait < 0) fail('export --wait takes seconds, 0 or more');
  // As the disk spells it: the name on CapCut's card. The caller may have typed another letter case, or a link.
  const folder = fs.realpathSync.native(projectDir), name = path.basename(folder);
  const built = () => { const build = buildProblem(projectDir, args.asIs); if (build) stop(build.code, build.message); };
  // Checked before queueing so a broken draft fails at once, and again right before CapCut opens:
  // the user, or another session, may have changed the project while this one waited.
  const prepare = () => {
    built();            // first: a project that is half written shows other problems too
    if (activeStage(projectDir)) stop('STAGE_ACTIVE', 'This project has an active stage: CapCut would export the draft without its staged edits. '
      + 'Run `capcutctl stage commit --project NAME` (or discard), then export again.');
    // The ledger-restored copy: a CapCut save strips the follow ender's identity, and the edit's
    // end (what the export must match) would then stop 3s short of the ender.
    const { doc, restored } = loadWorkingDoc(projectDir);
    const expected = reviewContentRange(doc, projectDir).end;
    assertNoTailPastContent(doc, expected);
    const problems = exportProblems(doc, projectDir, { out, asIs: args.asIs });
    if (problems.length) stop(problems[0].code, problems.map(p => p.message).join(' '), { problems });
    return { doc, restored, expected };
  };
  prepare();
  if (process.platform !== 'darwin') stop('EXPORT_MACOS_ONLY', 'the export drives CapCut itself, so it needs a Mac');
  if (!inCapcut(folder)) {
    stop('EXPORT_NOT_IN_CAPCUT', `CapCut shows only the projects of its drafts folder, and ${folder} is not in it. Give --project the name of a project `
      + `that CapCut shows, or put this folder into ${DEFAULT_ROOT} under a name of its own.`);
  }
  try { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(temp, ''); fs.unlinkSync(temp); }      // after the render it is too late
  catch (error) { stop('EXPORT_OUT_FOLDER', `no film can be written into ${path.dirname(out)} (${error.message}). Give --out another folder.`); }
  sweep(path.dirname(out), /^\.capcutctl-[0-9a-f-]{36}\.mp4$/);
  bridgeBinary();                // a missing Swift shows now, not with CapCut open
  // CapCut has no public headless renderer; a bounded native UI bridge uses its real engine.
  const clock = stopwatch(), deadline = awakeNow() + wait * 1000;
  let film = null, closed = null;          // `film`: the file of CapCut, and in the end the one with the name that was asked for
  const exportOnce = async () => {
    let ready, own, probe = null;
    do {
      await macReady({ deadline });
      ready = prepare();
      clock.lap('ready');
    } while (!(own = openCapcut(folder)));         // somebody opened CapCut first: wait for them
    clock.lap('launch');
    const sleepAgain = keepAwake(), run = {};
    return ending(async () => {
      built();          // one that saw no CapCut yet began to write while CapCut was starting
      const { staged, steps, quiet } = await stageNative(folder, { run });
      film = staged;
      clock.lap('bridge');
      Object.assign(clock.ms, steps);
      sweep(path.dirname(staged), /^capcutctl-unchecked-[0-9a-f]{16}\.mp4$/);
      probe = await waitForStagedExport(staged, ready.expected, { alive: () => processStart(own.pid) === own.started });
      clock.lap('render');
      return { ...ready, quiet, duration: Number(probe.format.duration) };
    }, () => {
      closed = closeOwnCapcut({ exported: Boolean(probe), front: () => (tookFront(run) ? '' : frontApp()) });
      sleepAgain();
      clock.lap('close');
      if (closed.theirs) process.stderr.write('CapCut stays open, because you are in it. The next export waits until you close it.\n');
      if (closed.ours && !closed.closed) process.stderr.write(`warning: CapCut (pid ${closed.pid}) did not close after the export\n`);
    });
  };
  /** From here on a film is there: whatever goes wrong, the message says where. */
  const named = async work => {
    try { return await work(); }
    catch (error) {
      if (!error.message.includes(film) && fs.existsSync(film)) error.message += film === out ? ` The film is exported: ${out}. Only what comes after that did not finish.` : ` The film is kept at ${film}.`;
      throw error;
    }
  };
  const publish = async ({ doc, duration }) => {
    const staged = film, failed = (error, way) => stop('EXPORT_PUBLISH_FAILED', `${error.message}. ${out} was not written. Export again ${way}.`);
    try { fs.copyFileSync(staged, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE); } catch (error) { failed(error, 'when that disk has room, or to another folder'); }
    // Every frame and sample must decode, and a rulebook check with `blocks: true` stops the file
    // here, with or without the gate: what it finds must never be posted. Both only read the file, so
    // they run side by side.
    const [decoded, answers] = await Promise.all([
      // Any word of ffmpeg counts as damage. With these two variables it also has words about itself.
      runAside('ffmpeg', ['-v', 'error', '-xerror', '-i', temp, '-f', 'null', '-'],
        { timeoutMs: 180000 + duration * 1000, env: { ...process.env, FFREPORT: undefined, AV_LOG_FORCE_COLOR: undefined } }),
      askRulebook(args, check => check.blocks, { doc, projectDir, video: temp, name: path.basename(out) }),
    ]);
    const failures = refusals(answers);
    if (decoded.error) failures.push({ id: 'decode', message: decoded.error.message, notRun: true });
    else if (decoded.status !== 0 || decoded.stderr.trim()) {          // ffmpeg 6.1 says what is broken, stops there, and ends with 0
      stop('EXPORT_DAMAGED', `the film cannot be played to its end (${decoded.stderr.trim().split('\n').pop() || `ffmpeg ended with ${decoded.signal || decoded.status}`}). ${out} was not written. Export again.`, { staged, ...(failures.length ? { failures } : {}) });
    }
    blockExport(temp, out, failures, () => fs.rmSync(staged, { force: true }));
    try { if (args.overwrite) fs.renameSync(temp, out); else fs.linkSync(temp, out); } catch (error) { failed(error, 'to a free name, or with --overwrite'); }
    film = out;
    fs.rmSync(staged, { force: true });
    clock.lap('checks');
    return answers;
  };
  const { doc, restored, quiet, duration, answers } = await ending(async () => {
    const made = await withExportTurn(name, () => {
      clock.lap('turn');
      return againAfterLock(exportOnce, { deadline });
    }, { waitSeconds: wait });
    return { ...made, answers: await named(() => publish(made)) };
  }, signal => {
    fs.rmSync(temp, { force: true });
    if (signal && film && film !== out) fs.rmSync(film, { force: true });      // nobody wants the film of an export that was stopped
  });
  return named(async () => {
    const grid = args.grid ? await exportGrid(out, typeof args.grid === 'string' ? args.grid : `${out}.grid.png`, args.times) : null;
    const result = { video: out, duration, grid: grid?.grid || null, xray: null,
      renderer: 'CapCut native', uiBridge: true, quiet, capcutClosed: closed.closed, ...(closed.theirs ? { capcutLeftOpen: 'somebody was in it when the export ended' } : {}),
      reviewCopy: args.reviewCopy ? await reviewCopy(out, duration) : null, timings: clock.ms };
    if (args.grid || args.reviewCopy) clock.lap('copies');
    if (args.noGate) {
      result.xray = args.xray ? await exportXray(out, projectDir, args.xray) : null;
      result.gate = { skipped: '--no-gate: not a final export' };
    } else await finalGates(result, { projectDir, doc, args, answers, metaRestored: restored.length });
    clock.done('gate');
    return result;
  });
}

/**
 * The profile the final gate judges with: the one the build used (build.json profile/style),
 * --profile/--style overriding. A recorded file that is gone, or a style it no longer has,
 * falls back to the default profile with a WARN rather than failing the export.
 */
async function finalProfile(projectDir, args) {
  const { loadProfile, applyStyle } = await import('./profile.mjs');
  const state = projectDir ? readBuildState(projectDir) : {};
  const file = args.profile ? path.resolve(args.profile) : (state.profile || null);
  const style = args.style ?? state.style ?? null;
  try {
    return { profile: applyStyle(loadProfile({ file }), style), file, style, warning: null };
  } catch (error) {
    if (!['PROFILE_MISSING', 'STYLE_UNKNOWN'].includes(error.code)) throw error;
    return { profile: loadProfile(), file, style, warning: `${error.code}: ${error.message} Gated with the default profile.` };
  }
}

const REVIEW_SKIPS = new Set(['REVIEW_ROUNDS_EXHAUSTED', 'REVIEW_DISCARDED_AGAIN']);

/** The last counted review a skip points at (error.lastFile), and that round's accepted blockers. */
function reviewSkip(error) {
  const file = error.lastFile || error.details?.lastFile || null;
  let blockers = [];
  if (file) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      blockers = (record.issues || []).filter(i => i.blocker && i.decision === 'accepted').map(i => `${i.id} ${i.issue}`);
    } catch { /* named without its blockers */ }
  }
  return { file, blockers };
}

/**
 * The finalization path every export takes: X-ray the file (with its own transcript), gate the
 * draft plus the X-ray, then — only if the gates pass, and only when the user switched it on,
 * because a copy of the film leaves the Mac — the Gemini watch-review, folded back in.
 * A FAIL leaves the export in place and sets the verdict; the CLI exits 1 on it.
 */
export async function finalGates(result, { projectDir, doc, args, answers = new Map(), xray = exportXray, gate = null, review = null, metaRestored = 0 }) {
  const { gateReport, foldXray, finaliseReport, writeGateRecord, noteRestoredMeta } = await import('./gate.mjs');
  const { profile, file: profileFile, style, warning } = await finalProfile(projectDir, args);
  const xrayDir = typeof args.xray === 'string' ? args.xray : `${result.video.replace(/\.mp4$/i, '')}.xray`;
  // The creator's own checks read the film while the X-ray measures it. The ones that can block a film have answered.
  // What the X-ray of an older film left there goes first: no check may judge that one.
  for (const name of ['xray.json', 'speech.json', 'text.json']) fs.rmSync(path.join(xrayDir, name), { force: true });
  const asking = askRulebook(args, check => !answers.has(check.id), { doc, projectDir, video: result.video });
  try { result.xray = await xray(result.video, projectDir, xrayDir, { speech: true }); }
  catch (error) {
    const failures = refusals(await asking);
    if (failures.length) error.details = { ...error.details, failures };
    throw error;
  }
  answers = new Map([...answers, ...await asking]);
  // The pauses edit.json declared (build.json records them) plus any --pause given here.
  const recorded = projectDir ? readBuildState(projectDir).pauses : null;
  const pauses = [...new Set([...(Array.isArray(recorded) ? recorded : []),
    ...[args.pause].flat().filter(v => v != null && v !== true).flatMap(v => String(v).split(','))]
    .map(Number).filter(Number.isFinite))];
  const report = gate ? gate({ doc, projectDir, profile, xrayDir, pauses })
    : foldXray(gateReport(doc, { projectDir, profile, pauses }), xrayDir, projectDir, { profile, draft: doc, pauses });
  report.profile = { name: profile.name, file: profileFile, style };
  if (warning) report.checks.push({ id: 'gate-profile', level: 'WARN', ok: false, message: warning, value: null, target: null });
  if (!args.noRulebook) {
    // The creator's own corrections (rulebook.mjs): forbidden text, their check commands, the eye checklist.
    const { applyRulebook, readSpeech } = await import('./rulebook.mjs');
    await applyRulebook(report, { doc, projectDir, file: args.rulebook || null, video: result.video, answers, speech: readSpeech(path.join(xrayDir, 'speech.json')) });
  }
  noteRestoredMeta(report, metaRestored);
  finaliseReport(report);
  // The profile that a build recorded comes with the project, and a project can be somebody else's: it says how to
  // judge the film, not where to send it.
  const { loadProfile } = await import('./profile.mjs');
  const wanted = !args.noReview && (args.gemini === true || (args.profile ? profile : loadProfile()).final?.gemini === true);
  if (report.verdict !== 'FAIL' && wanted) {
    const { reviewVideo, foldReview } = await import('./review-video.mjs');
    try {
      const record = await (review || reviewVideo)({ media: result.video, projectDir, speech: path.join(xrayDir, 'speech.json'),
        script: args.script ? path.resolve(args.script) : null, model: args.reviewModel || 'sonnet' });
      result.review = { file: record.file, round: record.round, model: record.model, status: record.status,
        blockers: record.issues.filter(i => i.blocker).map(i => `${i.id} ${i.issue}`), notes: record.issues.length };
      foldReview(report, record.file);
    } catch (error) {
      // Out of review rounds, or Gemini failed the sound check twice: the export has no Gemini
      // review, which the hand-off must say. Neither is a defect in the video, so both warn.
      if (REVIEW_SKIPS.has(error.code)) {
        const last = reviewSkip(error);
        result.review = { skipped: `${error.code}: ${error.message}`, code: error.code, lastFile: last.file, blockers: last.blockers };
        report.checks.push({ id: 'review', level: 'WARN', ok: false, value: null, target: null,
          message: `${error.code}: no Gemini review of this export; last counted review ${last.file || 'none'}`
            + `${last.blockers.length ? `, accepted blockers: ${last.blockers.join('; ')}` : ', no accepted blockers'} — name it in the hand-off` });
      } else {
        result.review = { error: `${error.code || 'REVIEW_FAILED'}: ${error.message}` };
        report.checks.push({ id: 'review', level: 'FAIL', ok: false, message: result.review.error, value: null, target: null });
      }
    }
  } else {
    result.review = { skipped: args.noReview ? '--no-review' : wanted ? 'the gate is FAIL: correct it, then export again'
      : 'off. --gemini lets Gemini watch this film, "final": {"gemini": true} in your profile lets it watch each one' };
  }
  finaliseReport(report);
  report.recorded = writeGateRecord(projectDir, report);
  result.gate = { verdict: report.verdict, failed: report.failed, warned: report.warned, record: report.recorded,
    checks: report.checks.filter(c => !c.ok).map(c => `${c.level} ${c.id}: ${c.message}`) };
  return result;
}

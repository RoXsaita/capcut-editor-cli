/**
 * What has to be true around a native export, so it neither fails on something a file check can
 * see nor leaves CapCut open for the next agent.
 *
 *  - exportProblems: media CapCut would stop on with its "Link media" window, disk space, a
 *    project without clips or without a sound, and one whose last build failed.
 *  - withExportTurn: one export at a time on this Mac. A second one waits its turn.
 *  - macReady: wait for the screen and for the CapCut that somebody works in.
 *  - openCapcut / closeOwnCapcut: start CapCut when it is closed, and afterwards end only the
 *    CapCut this tool started. One the user opened is never quit or killed here.
 *  - firstOnHome: put the project first on CapCut's Home, so nobody has to scroll for its card.
 *  - keepAwake: no display sleep, and so no lock, in the middle of an export.
 *
 * Nothing here sleeps for a fixed time: waiting for CapCut's window is native/flow.swift's job,
 * and it looks instead of counting. Every limit counts only the time that the Mac was awake.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { DEFAULT_ROOT, allSegments, capcutProcess, closeCapcut, isCapCutCachePath, managedFile, resolveMediaPath, sleepSync, stableJson, withProjectLock } from './core.mjs';
import { STATE_DIR, awakeNow, bridgeCheck, ending, stop } from './native.mjs';

const CAPCUT = 'com.lemon.lvoverseas';
const lockFile = () => path.join(STATE_DIR(), 'export.lock');
const ownerFile = () => path.join(STATE_DIR(), 'opened-capcut.json');
/** Somebody works in the CapCut that an export opened: from now on it is theirs. */
const markTheirs = own => fs.writeFileSync(ownerFile(), JSON.stringify({ ...own, theirs: true }));
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi)$/i;
const MIN_FREE_GB = 5;            // CapCut refuses to export below this
const readJsonFile = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** Entries of CapCut's media panel (draft_meta_info.json) whose file is gone. */
export function staleMediaPanel(projectDir) {
  const meta = readJsonFile(path.join(projectDir, 'draft_meta_info.json'));
  return (meta?.draft_materials || []).flatMap(group => (group.value || [])
    .map(entry => entry.file_Path)
    .filter(file => typeof file === 'string' && path.isAbsolute(file) && !fs.existsSync(file)));
}

/**
 * Point stale media-panel entries at the project's own copy, and drop those the timeline does not
 * use. An entry still on the timeline is left for the user: its file is really missing.
 */
export function repairMediaPanel(projectDir, { dryRun = false } = {}) {
  const file = path.join(projectDir, 'draft_meta_info.json');
  const stale = new Set(staleMediaPanel(projectDir));
  const result = { relinked: [], dropped: [], missing: [] };
  if (!stale.size) return result;
  const meta = readJsonFile(file);
  const onTimeline = new Set(timelineMedia(readJsonFile(path.join(projectDir, 'draft_info.json')) || {}, projectDir).map(m => m.file));
  const localDir = path.join(projectDir, 'Resources', 'CapcutctlMedia');
  const local = fs.existsSync(localDir) ? fs.readdirSync(localDir) : [];
  for (const group of meta.draft_materials) {
    group.value = (group.value || []).filter(entry => {
      if (!stale.has(entry.file_Path)) return true;
      const name = path.basename(entry.file_Path), suffix = `__${name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const copies = local.filter(n => n === name || n.endsWith(suffix));
      if (copies.length === 1) {
        result.relinked.push(name);
        entry.file_Path = path.join(localDir, copies[0]);
        return true;
      }
      if (onTimeline.has(entry.file_Path)) { result.missing.push(entry.file_Path); return true; }
      result.dropped.push(name);
      return false;
    });
  }
  if (!dryRun && (result.relinked.length || result.dropped.length)) {
    fs.copyFileSync(file, `${file}.bak_capcutctl`);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(meta));
    fs.renameSync(temp, file);
  }
  return result;
}

/** Media the timeline really plays, with the file each resolves to. CapCut's own cache is not ours to judge. */
function timelineMedia(doc, projectDir) {
  const used = new Set(allSegments(doc).map(({ segment }) => segment.material_id));
  return ['videos', 'audios'].flatMap(kind => (doc.materials?.[kind] || [])
    .filter(material => used.has(material.id) && material.path)
    .map(material => ({ material, kind, file: resolveMediaPath(material.path, projectDir) || material.path }))
    .filter(({ file }) => path.isAbsolute(file) && !isCapCutCachePath(file)));
}

const failedBuildFile = projectDir => managedFile(projectDir, '.capcutctl/build-failed.json');
/** What a project holds, wherever it is and however its path was typed: a command writes the path into the draft as it got it. */
const draftHash = projectDir => crypto.createHash('sha256').update([real(projectDir), path.resolve(projectDir)]
  .reduce((text, place) => text.replace(new RegExp(place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ''), fs.readFileSync(path.join(projectDir, 'draft_info.json'), 'utf8'))).digest('hex');

/**
 * What an export must know of the last build. `running`: from before its first write; a build writes the
 * project in steps, and one that was killed leaves this note behind. An error: it failed and left the
 * version from before it, and scripts went on to export that; any later change to the project ends this
 * note. Null: it ended well.
 */
export function noteBuild(projectDir, error = null, { running = false } = {}) {
  const file = failedBuildFile(projectDir);
  if (!error && !running) { fs.rmSync(file, { force: true }); return; }
  let started = null;
  try { if (running) started = processStart(process.pid); } catch { /* a sandbox starts no `ps`, and a build needs none */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...(running ? { pid: process.pid, started }
    : { code: error.code || null, message: String(error.message || error).split('\n')[0], draft: draftHash(projectDir) }) }));
}

/** The last build of this project, when an export must not take it: it still runs, it was stopped in the middle, or it failed. */
export function buildProblem(projectDir, asIs = false) {
  const build = readJsonFile(failedBuildFile(projectDir)), at = `${build?.at?.slice(0, 16)}Z`;
  if (build?.started && processStart(build.pid) === build.started) {
    return { code: 'EXPORT_BUILD_RUNNING', message: `A build changes this project right now (pid ${build.pid}, since ${at}). Nothing was exported. Run the same export when it has ended.` };
  }
  if (!build || asIs) return null;
  if (build.pid) return { code: 'EXPORT_BUILD_FAILED', message: `The last build did not end (${at}, pid ${build.pid}): it was stopped, or it still runs in a sandbox. So this project can be half built. Build again, or export it as it is with --as-is.` };
  return build.draft !== draftHash(projectDir) ? null : { code: 'EXPORT_BUILD_FAILED',
    message: `The last build failed (${at}, ${build.message}), so this is the version from before it. Build again, or export this version with --as-is.` };
}

/** A film with footage and no clip that can be heard: an edit that stopped halfway looks like this. */
function isSilent(doc) {
  const footage = new Set((doc.materials?.videos || []).filter(m => m.type === 'video').map(m => m.id));
  const clips = allSegments(doc).filter(({ track, segment }) => track.type === 'audio' || footage.has(segment.material_id));
  const muted = segment => segment.volume === 0 && !(segment.common_keyframes || []).some(b => b.property_type === 'KFTypeVolume');
  return clips.length > 0 && clips.every(({ segment }) => muted(segment));
}

/** Every reason this export would stop, each with its fix. Empty = go. */
export function exportProblems(doc, projectDir, { out = null, freeBytes = null, asIs = false } = {}) {
  const problems = [];
  if (!allSegments(doc).length) {
    return [{ code: 'EXPORT_PROJECT_EMPTY', message: 'The project has no clips: nothing was built into it. Build it, then export.' }];
  }
  if (!asIs && isSilent(doc)) problems.push({ code: 'EXPORT_NO_SOUND', message: 'Nothing in this project can be heard: every clip is muted and there is no sound. '
    + 'The step that adds the voice did not run. Run it, or export a silent film with --as-is.' });
  const missing = new Set(), mistyped = new Set();
  for (const { material, kind, file } of timelineMedia(doc, projectDir)) {
    if (!fs.existsSync(file)) missing.add(file);
    if (kind === 'videos' && material.type === 'photo' && VIDEO_EXT.test(file)) mistyped.add(material.id);
  }
  const names = set => [...set].slice(0, 4).map(f => path.basename(f)).join(', ') + (set.size > 4 ? `, +${set.size - 4} more` : '');
  if (missing.size) problems.push({ code: 'EXPORT_MEDIA_MISSING', message: `${missing.size} file(s) on the timeline are gone: ${names(missing)}. Put them back or replace-media.` });
  if (mistyped.size) problems.push({ code: 'EXPORT_MEDIA_TYPE', message: `${mistyped.size} video(s) are marked as photos (${[...mistyped].slice(0, 4).join(', ')}). Run replace-media on the clip again with the same file.` });
  const stale = new Set(staleMediaPanel(projectDir).filter(file => !missing.has(file)));
  if (stale.size) problems.push({ code: 'EXPORT_MEDIA_PANEL', message: `CapCut's media panel lists ${stale.size} file(s) that are gone: ${names(stale)}. Run capcutctl localize --project NAME.` });
  const free = (bytes => bytes == null ? null : bytes / 1e9)(freeBytes ?? freeSpace(out ? path.dirname(path.resolve(out)) : projectDir));
  if (free != null && free < MIN_FREE_GB) problems.push({ code: 'EXPORT_DISK_LOW', message: `${free.toFixed(1)} GB free; CapCut needs ${MIN_FREE_GB} GB.` });
  return problems;
}

function freeSpace(dir) {
  let at = dir;
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  try { const s = fs.statfsSync(at); return s.bavail * s.bsize; } catch { return null; }
}

/** Hold the display awake until the returned function is called, or this process ends. */
export function keepAwake({ start = () => spawn('caffeinate', ['-d', '-i', '-w', String(process.pid)], { stdio: 'ignore' }) } = {}) {
  const child = start();
  child.on('error', () => { /* no caffeinate: the export works without it */ });
  child.unref();
  return () => { child.kill(); };
}

/** Light the display again. It opens no password lock: that stays the user's. */
const wakeDisplay = () => { try { execFileSync('caffeinate', ['-u', '-t', '2']); } catch { /* the check that follows tells */ } };

/**
 * Wait, until `deadline`, for what only time or the user can change: a locked or sleeping screen, a
 * recording of the screen, a CapCut that somebody works in. Each reason is said once, and past the
 * deadline it is an error.
 */
export async function macReady({ deadline = Infinity, check = bridgeCheck, status = capcutProcess, started = processStart, close = closeOwnCapcut, wake = wakeDisplay,
  sleep = ms => new Promise(r => setTimeout(r, ms)), now = awakeNow, note = text => process.stderr.write(`${text}\n`) } = {}) {
  const locked = screen => ['EXPORT_SESSION_LOCKED', screen.lid === 'closed' ? "the laptop's lid is closed" : screen.locked ? 'the Mac is locked' : 'the display sleeps'];
  /** Why the export cannot start now: [code, reason], or []. */
  const hindrance = async () => {
    let screen = await check();
    if (!screen.accessibility) stop('EXPORT_ACCESSIBILITY_REQUIRED', 'allow this terminal or app in System Settings > Privacy & Security > Accessibility, then export again.');
    if (screen.locked) return locked(screen);
    if (screen.recorded) return ['EXPORT_SCREEN_RECORDED', 'the screen is being recorded or shared'];
    // An interrupted export can leave its CapCut open. In front, somebody works in it, and from then on it is theirs. Else it is closed.
    const left = ownCapcut({ status, started });
    if (left && screen.front === CAPCUT) markTheirs(left);
    else if (left && !left.theirs) close();
    const { running } = status();
    if (running == null) stop('EXPORT_APP_STATE_UNKNOWN', 'could not tell whether CapCut is running. See `capcutctl status`, then export again.');
    if (running) return ['EXPORT_CAPCUT_IN_USE', 'CapCut is open and somebody may be working in it (if nobody is: `capcutctl close`)'];
    if (screen.asleep) { wake(); screen = await check(); }      // nothing else is in the way
    return screen.asleep || screen.locked ? locked(screen) : [];
  };
  for (const said = new Set(); ;) {
    const [code, reason] = await hindrance();
    if (!code) return;
    if (now() >= deadline) stop(code, `${reason}. Nothing was exported. Run the same export later, or with a longer --wait SECONDS.`);
    if (!said.has(reason)) { said.add(reason); note(`waiting: ${reason}`); }
    await sleep(1000);
  }
}

const askPs = pid => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });

/**
 * When a process started, so a recycled pid is never mistaken for the one we knew. Null = gone. The text
 * is the same in every language and time zone: another shell compares it with the one in a lock.
 */
export function processStart(pid, { ask = askPs, tries = 20 } = {}) {
  for (; ; tries--) {
    try { return ask(pid).trim() || null; }
    catch (error) {
      if (error.status === 1) return null;
      if (tries > 0 && ['EAGAIN', 'ENOMEM'].includes(error.code)) { sleepSync(100); continue; }        // a full Mac starts no program for a moment
      // A sandbox starts no `ps`. "Gone" would be a guess that takes the lock of a living export away.
      stop('PROCESS_LIST_REFUSED', `ps does not start here (${error.code || `exit ${error.status}`}), so nothing can tell if an export still runs. Run this command outside the sandbox.`);
    }
  }
}

/**
 * The export that holds the lock, or null. The lock of a dead one is taken away. When another command stops
 * that for the moment, the dead one is still the holder: the caller waits, and its error says what is in the way.
 */
export function retireDeadLock({ started = processStart } = {}) {
  const file = lockFile();
  const read = () => {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? '' : null;      // a link that leads nowhere takes the place too
    }
  };
  const text = read();
  if (text == null) return null;
  let holder = null;
  try { holder = JSON.parse(text); } catch { /* a power cut left half a file: nobody holds it */ }
  const living = () => holder && started(holder.pid) === holder.started;
  if (living()) return holder;
  // Two waiters can read the same dead lock, and one can have its turn before the other one acts. So they act one
  // by one, and only on the lock that they read. The lock of a living export must not leave its place, even for a
  // moment: a third waiter would take a turn beside it.
  try {
    withProjectLock(STATE_DIR(), () => { if (read() === text && !living()) fs.unlinkSync(file); }, { waitMs: 1000 });
  } catch (error) {
    if (error.code !== 'LOCKED') throw error;
    return { project: 'an export that died', pid: null, ...holder, lock: error.message };
  }
  return null;
}

/**
 * Run `work` while holding this Mac's export lock, waiting up to waitSeconds for another export.
 * A lock whose process is gone is taken over.
 */
export async function withExportTurn(project, work, { waitSeconds = 900, sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = awakeNow, started = processStart, note = text => process.stderr.write(`${text}\n`) } = {}) {
  const file = lockFile(), mine = { pid: process.pid, started: started(process.pid), project };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = now() + waitSeconds * 1000;
  for (let told = false; ;) {
    const temp = `${file}.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(mine));
    try { fs.linkSync(temp, file); break; }        // atomic: the lock appears with its owner already in it
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { fs.unlinkSync(temp); }
    const holder = retireDeadLock({ started });
    if (!holder) continue;
    if (now() >= deadline) stop('EXPORT_BUSY', `"${holder.project}" is exporting (pid ${holder.pid}). Run again later, or pass --wait SECONDS.`, holder);
    if (!told) { note(`waiting for the export of "${holder.project}" to finish`); told = true; }
    await sleep(500);
  }
  return ending(work, () => { if (readJsonFile(file)?.pid === process.pid) fs.rmSync(file, { force: true }); });
}

/** The export of another process that has its own CapCut open right now, or null. One that still waits has none, whatever CapCut is open. */
function exportInCapcut({ status = capcutProcess, started = processStart } = {}) {
  const holder = readJsonFile(lockFile());
  return holder && holder.pid !== process.pid && started(holder.pid) === holder.started
    && ownCapcut({ status, started })?.by === holder.pid ? holder : null;
}

/** That export, for a command that can wait until its CapCut closes by itself. */
export function runningExport(options) {
  try { return exportInCapcut(options); } catch { return null; }      // `ps` does not start here: an open CapCut then refuses the write
}

/**
 * Refuse to quit the CapCut another session is exporting from. One the user opened may close: an
 * export never uses it, and a waiting export needs exactly that.
 */
export function assertNoExportRunning(options) {
  const holder = exportInCapcut(options);
  if (holder) stop('EXPORT_BUSY', `"${holder.project}" is exporting (pid ${holder.pid}); closing CapCut now would break it. It closes by itself when that export ends.`, holder);
}

/** The running CapCut if this tool started it (and it is still that process), else null. */
export function ownCapcut({ status = capcutProcess, started = processStart } = {}) {
  const record = readJsonFile(ownerFile());
  if (!record || !status().pids.map(String).includes(String(record.pid))) return null;
  return started(record.pid) === record.started ? record : null;
}

const real = folder => { try { return fs.realpathSync.native(folder); } catch { return path.resolve(folder); } };
const libraryFile = projectDir => path.join(path.dirname(real(projectDir)), 'root_meta_info.json');
const rowIn = (library, projectDir) => library?.all_draft_store?.find(entry => entry.draft_fold_path && real(entry.draft_fold_path) === real(projectDir));

/**
 * Can CapCut open this project? It shows one drafts folder: the usual one, or, when its user chose another,
 * the one whose library names this very folder. A copy in any other place has the name of a project that
 * CapCut does show, and the export took that one. So has a project in its recycle bin, which has a library too.
 */
export const inCapcut = projectDir => path.dirname(real(projectDir)) === real(DEFAULT_ROOT)
  || (path.basename(path.dirname(real(projectDir))) !== '.recycle_bin' && Boolean(rowIn(readJsonFile(libraryFile(projectDir)), projectDir)));

/**
 * Put this project first on CapCut's Home. Home sorts by the time in CapCut's own library file and
 * lists only the cards near the top, so an older project meant scrolling to find it. CapCut reads
 * the file when it starts: call this only while it is closed. `new` and `rm` change the same file
 * under the same lock (create.mjs). Returns false for a project the library does not hold.
 */
export function firstOnHome(projectDir, { now = Date.now } = {}) {
  const file = libraryFile(projectDir);
  return withProjectLock(STATE_DIR(), () => {
    const library = readJsonFile(file), mine = rowIn(library, projectDir);
    if (!mine) return false;
    if (library.all_draft_store.every(entry => entry === mine || !(entry.tm_draft_modified >= mine.tm_draft_modified))) return true;
    mine.tm_draft_modified = now() * 1000;
    fs.copyFileSync(file, `${file}.bak_capcutctl`);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, stableJson(library));
    fs.renameSync(temp, file);
    return true;
  });
}

// Qt's own switches: without them CapCut comes to the front when it starts and with every window it opens.
const BEHIND = ['QT_MAC_DISABLE_FOREGROUND_APPLICATION_TRANSFORM=1', 'QT_MAC_SET_RAISE_PROCESS=0'].flatMap(pair => ['--env', pair]);

/**
 * Start CapCut behind the user's apps, with this project first on Home, and keep which process it is and
 * who opened it: { pid, started, by }. Null when a CapCut runs already: that one is never ours to drive.
 */
export function openCapcut(projectDir, { status = capcutProcess, launch = () => execFileSync('open', ['-g', ...BEHIND, '-b', CAPCUT], { stdio: 'pipe' }),
  started = processStart, sleep = sleepSync } = {}) {
  if (status().running !== false) return null;
  try { firstOnHome(projectDir); } catch { /* its card is further down then, and the bridge looks there too */ }
  for (let again = false; ; again = true) {
    if (status().running !== false) return null;     // the library's lock can take seconds
    try { launch(); break; }
    catch (error) {
      const why = String(error.stderr || '').trim() || error.message;
      if (again || !why.includes('-600')) stop('EXPORT_APP_CLOSED', `CapCut did not start (${why}). Open it once by hand, then export again.`);
      sleep(1000);                                   // macOS can answer -600 for a moment after a CapCut has ended
    }
  }
  for (let i = 0; i < 300; i++) {
    sleep(100);
    const [pid] = status().pids, own = { pid: String(pid), started: pid ? started(pid) : null, by: process.pid };
    if (own.started) { fs.writeFileSync(ownerFile(), JSON.stringify(own)); return own; }
  }
  return stop('EXPORT_APP_CLOSED', 'CapCut did not start within 30 s. Export again.');
}

/**
 * End the CapCut this tool started. After an export its "finished" sheet refuses every quit, and
 * nothing in it is unsaved, so `exported` ends that one process at once; otherwise it gets a
 * normal quit first. Anything else that is running is left alone, and so is ours when somebody is in it
 * (`front`, the app in front, for the end of an export).
 */
export function closeOwnCapcut({ exported = false, front = () => '', status = capcutProcess, started = processStart, quit = () => closeCapcut({ timeoutMs: 8000 }),
  terminate = pid => process.kill(Number(pid), 'SIGTERM'), sleep = sleepSync } = {}) {
  const own = ownCapcut({ status, started });
  if (!own) return { closed: status().running === false, ours: false };
  if (front() === CAPCUT) { markTheirs(own); return { closed: false, ours: false, theirs: true }; }
  const gone = () => started(own.pid) !== own.started;
  if (!exported) { try { quit(); } catch { /* refused: terminate below */ } }
  if (!gone()) {
    try { terminate(own.pid); } catch { /* already gone, or not ours to signal: the wait below tells */ }
    for (let i = 0; i < 150 && !gone(); i++) sleep(100);
  }
  if (!gone()) return { closed: false, ours: true, pid: own.pid };
  fs.rmSync(ownerFile(), { force: true });
  return { closed: true, ours: true };
}

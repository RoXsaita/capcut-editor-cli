/**
 * What has to be true around a native export, so it neither fails on something a file check can
 * see nor leaves CapCut open for the next agent.
 *
 *  - exportProblems: media CapCut would stop on with its "Link media" window, disk space, a
 *    project without clips, and one whose last build failed.
 *  - withExportTurn: one export at a time on this Mac. A second one waits its turn.
 *  - openCapcut / closeOwnCapcut: start CapCut when it is closed, and afterwards end only the
 *    CapCut this tool started. One the user opened is never quit or killed here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CapcutError, allSegments, capcutProcess, capcutStatus, closeCapcut, isCapCutCachePath, managedFile, resolveMediaPath, withProjectLock } from './core.mjs';

export const STATE_DIR = () => process.env.CAPCUTCTL_STATE_DIR || path.join(os.homedir(), '.capcutctl');
const lockFile = () => path.join(STATE_DIR(), 'export.lock');
const ownerFile = () => path.join(STATE_DIR(), 'opened-capcut.json');
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi)$/i;
const MIN_FREE_GB = 5;            // CapCut refuses to export below this
// ponytail: fixed wait for Home to settle; 25 s is what worked in practice on cold starts.
const HOME_SETTLE_MS = 25000;
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
const draftHash = projectDir => crypto.createHash('sha256').update(fs.readFileSync(path.join(projectDir, 'draft_info.json'), 'utf8').replaceAll(path.resolve(projectDir), '')).digest('hex');

/**
 * Keep that the last build failed (`error`), or forget it (null). A failed build leaves the version
 * from before it, and scripts went on to export that. Any later change to the project ends the note.
 */
export function noteBuild(projectDir, error = null) {
  const file = failedBuildFile(projectDir);
  if (!error) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), code: error.code || null,
    message: String(error.message || error).split('\n')[0], draft: draftHash(projectDir) }));
}

/** Every reason this export would stop, each with its fix. Empty = go. */
export function exportProblems(doc, projectDir, { out = null, freeBytes = null, asIs = false } = {}) {
  const problems = [];
  if (!allSegments(doc).length) {
    return [{ code: 'EXPORT_PROJECT_EMPTY', message: 'The project has no clips: nothing was built into it. Build it, then export.' }];
  }
  const failed = asIs ? null : readJsonFile(failedBuildFile(projectDir));
  if (failed && failed.draft === draftHash(projectDir)) {
    problems.push({ code: 'EXPORT_BUILD_FAILED', message: `The last build failed (${failed.at.slice(0, 16)}Z, ${failed.message}), so this is the version from before it. `
      + 'Build again, or export this version with --as-is.' });
  }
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

/** True when the Mac is locked: native export drives the screen, so it cannot run. */
export function screenLocked() {
  try { return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(execFileSync('ioreg', ['-n', 'Root', '-d1'], { encoding: 'utf8' })); } catch { return false; }
}

/**
 * When a process started, so a recycled pid is never mistaken for the one we knew. Null = gone. The text
 * is the same in every language and time zone: another shell compares it with the one in a lock.
 */
export function processStart(pid) {
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim() || null; } catch { return null; }
}

/** The living export that holds the lock, or null. The lock of a dead one is taken away. */
export function retireDeadLock({ started = processStart } = {}) {
  const file = lockFile(), read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  const text = read();
  if (text == null) return null;
  let holder = null;
  try { holder = JSON.parse(text); } catch { /* a power cut left half a file: nobody holds it */ }
  const living = () => holder && started(holder.pid) === holder.started;
  if (living()) return holder;
  // Two waiters can read the same dead lock, and one can have its turn before the other one acts. So they act one
  // by one, and only on the lock that they read. The lock of a living export must not leave its place, even for a
  // moment: a third waiter would take a turn beside it.
  withProjectLock(STATE_DIR(), () => { if (read() === text && !living()) fs.unlinkSync(file); });
  return null;
}

/**
 * Run `work` while holding this Mac's export lock, waiting up to waitSeconds for another export.
 * A lock whose process is gone is taken over.
 */
export async function withExportTurn(project, work, { waitSeconds = 900, sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = Date.now, started = processStart, note = text => process.stderr.write(`${text}\n`) } = {}) {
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
    if (now() >= deadline) {
      throw new CapcutError(`EXPORT_BUSY: "${holder.project}" is exporting (pid ${holder.pid}). Run again later, or pass --wait SECONDS.`,
        { code: 'EXPORT_BUSY', exitCode: 2, details: holder });
    }
    if (!told) { note(`waiting for the export of "${holder.project}" to finish`); told = true; }
    await sleep(3000);
  }
  try { return await work(); }
  finally { if (readJsonFile(file)?.pid === process.pid) fs.rmSync(file, { force: true }); }
}

/** Another process's export that has its own CapCut open right now, or null. That CapCut closes by itself. */
export function runningExport({ status = capcutProcess, started = processStart } = {}) {
  const holder = readJsonFile(lockFile());
  return holder && holder.pid !== process.pid && started(holder.pid) === holder.started && ownCapcut({ status, started }) ? holder : null;
}

/** Refuse to quit CapCut under another session's export. */
export function assertNoExportRunning({ started = processStart } = {}) {
  const holder = readJsonFile(lockFile());
  if (holder && started(holder.pid) === holder.started) {
    throw new CapcutError(`EXPORT_BUSY: "${holder.project}" is exporting (pid ${holder.pid}); closing CapCut now would break it.`,
      { code: 'EXPORT_BUSY', exitCode: 2, details: holder });
  }
}

/** The running CapCut if this tool started it (and it is still that process), else null. */
export function ownCapcut({ status = capcutStatus, started = processStart } = {}) {
  const record = readJsonFile(ownerFile());
  if (!record || !status().pids.map(String).includes(String(record.pid))) return null;
  return started(record.pid) === record.started ? record : null;
}

/** Start CapCut when it is closed and remember that we did. Returns true when we started it. */
export function openCapcut(projectDir = null, { status = capcutStatus, launch = () => execFileSync('open', ['-b', 'com.lemon.lvoverseas']),
  started = processStart, sleep = sleepSync, settleMs = HOME_SETTLE_MS } = {}) {
  if (status().running) return false;
  launch();
  let pid = null;
  for (let i = 0; i < 60 && !pid; i++) { sleep(500); pid = status().pids[0] || null; }
  if (!pid) throw new CapcutError('EXPORT_APP_CLOSED: CapCut did not start.', { code: 'EXPORT_APP_CLOSED', exitCode: 2 });
  fs.mkdirSync(STATE_DIR(), { recursive: true });
  fs.writeFileSync(ownerFile(), JSON.stringify({ pid: String(pid), started: started(pid), project: projectDir }));
  sleep(settleMs);
  return true;
}

/**
 * End the CapCut this tool started: a normal quit, then (its export-finished sheet refuses the
 * quit) a terminate signal to that one process. Anything else that is running is left alone.
 */
export function closeOwnCapcut({ status = capcutStatus, started = processStart, quit = () => closeCapcut({ timeoutMs: 8000 }),
  terminate = pid => process.kill(Number(pid), 'SIGTERM'), sleep = sleepSync } = {}) {
  const own = ownCapcut({ status, started });
  if (!own) return { closed: !status().running, ours: false };
  // Another project on screen means somebody took this CapCut over: theirs now.
  const open = status().openDraft;
  if (open && own.project && !open.startsWith(own.project + path.sep)) {
    fs.rmSync(ownerFile(), { force: true });
    return { closed: false, ours: false };
  }
  const gone = () => started(own.pid) !== own.started;
  try { quit(); } catch { /* refused: terminate below */ }
  if (!gone()) {
    try { terminate(own.pid); } catch { /* already gone, or not ours to signal: the wait below tells */ }
    for (let i = 0; i < 30 && !gone(); i++) sleep(500);
  }
  if (!gone()) return { closed: false, ours: true, pid: own.pid };
  fs.rmSync(ownerFile(), { force: true });
  return { closed: true, ours: true };
}

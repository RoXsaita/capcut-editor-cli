/**
 * What `capcutctl preflight` says beside its machine check: what failed in the last 7 days, how the exports
 * went, and what needs a hand now. It reads the log, the export lock, the staged copies and the free disk space.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STAGE_OF, STAGE_RENAMED, activeStage, projectName, readJson, shq } from './core.mjs';
import { processStart } from './export-guard.mjs';
import { DAY, append, quietly, readLog, stateFile } from './run-log.mjs';
import { stageDirFor, stageRoot } from './stage.mjs';

const STAGE_DAYS = 3, FREE_GB = 10;      // CapCut needs 5 GB for an export, and one edit can take the rest

/** The home folder has the name of the user, and people paste these lines. A fix keeps it: it is a command to run. */
export function tilde(text) {
  const home = path.resolve(os.homedir()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${home}(?![\\w.-]*\\w)`, 'g'), '~');      // `ann2` is another folder than `ann`
}

/** What two lines of the same failure share: a crash its place, else the code, else what it said. */
const sameFailure = ({ kind, where, code, msg }) => (kind === 'crash' && where) || code || msg || kind;

function grouped(lines) {
  const groups = new Map();
  for (const line of lines) {
    const { code = null, kind, where, msg, fix, cmd, at } = line, same = sameFailure(line), seen = groups.get(same) || { count: 0, commands: [] };
    groups.set(same, { code, kind, count: seen.count + 1, commands: [...new Set([...seen.commands, cmd])], last: at, where, msg, fix });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

export function health({ now = Date.now(), statfs = fs.statfsSync, started = processStart } = {}) {
  const log = readLog(), week = log.filter(line => now - Date.parse(line.at) < 7 * DAY);
  const tries = week.filter(line => line.cmd === 'export' && line.kind !== 'usage');
  // `verdict`: the file is there and the gate did not like the edit. The export itself worked.
  const good = tries.filter(line => ['ok', 'verdict'].includes(line.kind));
  const seconds = good.map(line => line.secs).sort((a, b) => a - b);
  const saidNo = {};
  for (const line of week) if (line.kind === 'verdict') saidNo[line.cmd] = (saidNo[line.cmd] || 0) + 1;
  return {
    exports: { tries: tries.length, good: good.length, medianSeconds: seconds[Math.floor(seconds.length / 2)] ?? null },
    failures: grouped(week.filter(line => ['usage', 'refused', 'busy', 'crash', 'killed'].includes(line.kind))),
    saidNo,
    action: [...newCrashes(log), ...deadExport(started), ...oldStages(now), ...littleDisk(statfs)],
  };
}

function deadExport(started) {
  const lock = quietly(() => readJson(stateFile('export.lock')));
  return !lock || quietly(() => started(lock.pid) === lock.started, true) ? []      // when `ps` does not start, nobody knows
    : [{ what: `An export of "${lock.project}" died and left its lock.`, fix: 'capcutctl close' }];
}

function oldStages(now) {
  return quietly(() => fs.readdirSync(stageRoot()), []).flatMap(name => quietly(() => {
    const stage = path.join(stageRoot(), name), { live, startedAt } = readJson(path.join(stage, STAGE_OF));
    const days = Math.floor((now - Math.max(Date.parse(startedAt), fs.statSync(path.join(stage, 'draft_info.json')).mtimeMs)) / DAY);
    // Under another name it was put aside, by hand or after its commit: nothing to do, and `stage commit` is about another copy.
    if (!(days >= STAGE_DAYS) || name !== path.basename(stageDirFor(live, ''))) return [];
    // The edits can exist only in the copy, so no advice here deletes it. And a new project that has the old
    // name of the staged one does not count: `stage commit` finds no stage there, or a copy of its own.
    const idle = `Nobody has touched the staged copy of "${path.basename(live)}" for ${days} days`;
    return [quietly(() => activeStage(live))?.startedAt === startedAt ? { what: `${idle}.`, fix: `capcutctl stage commit --project ${shq(projectName(live))}` }
      : { what: `${idle}, and no project belongs to it. Only ${stage} has its edits.`, fix: STAGE_RENAMED }];
  }, []));
}

function littleDisk(statfs) {
  const free = quietly(() => { const disk = statfs(os.homedir()); return disk.bavail * disk.bsize / 1e9; });
  return free == null || free >= FREE_GB ? [] : [{ what: `Only ${free.toFixed(1)} GB of disk space is free.`, fix: 'make room; an export stops below 5 GB' }];
}

/** The crashes that no look after them has shown. After = by their place in the file: a run that began before a look can end after it. */
function newCrashes(log) {
  const shown = new Set(), fresh = [];
  for (const line of [...log].reverse()) {
    if (line.kind === 'look') for (const crash of line.shown || []) shown.add(crash);
    if (line.kind === 'crash' && !shown.has(sameFailure(line))) fresh.unshift(line);
  }
  return grouped(fresh).map(crash => ({ crash: sameFailure(crash),
    what: `capcutctl ${crash.commands.join(', ')} crashed${crash.count > 1 ? ` ${crash.count} times` : ''}: ${[crash.code, crash.msg].filter(Boolean).join(' ')}`,
    fix: `repair the tool${crash.where ? ` at src/${crash.where}` : ''}` }));
}

/** The lines at the end of `capcutctl preflight`. */
export function healthText({ exports, failures, saidNo, action }) {
  const no = Object.entries(saidNo).map(([cmd, count]) => `${cmd} ${count}x`);
  return ['', 'The last 7 days',
    `  exports: ${exports.tries ? `${exports.good} of ${exports.tries} good${exports.good ? `, median ${Math.round(exports.medianSeconds)} s` : ''}` : 'none'}`,
    ...failures.slice(0, 6).flatMap(({ count, code, kind, commands, msg, fix }) => [
      `  ${count}x ${code ? `${code} (${kind})` : kind} in ${commands.join(', ')}${msg ? `: ${msg.slice(0, 120)}` : ''}`, ...(fix ? [`         fix: ${fix}`] : [])]),
    failures.length > 6 ? `  and ${failures.length - 6} more in ${tilde(stateFile('log.jsonl'))}` : failures.length ? null : '  failures: none',
    no.length ? `  answered no or FAIL: ${no.join(', ')}` : null,
    '', action.length ? 'Needs action' : 'Nothing needs action.', ...action.map(({ what, fix }) => `  ${tilde(what)}\n         fix: ${fix}`),
  ].filter(line => line != null);
}

/**
 * `preflight --brief`: no line, or at most 5. It says a crash one time, and the rest each time until it is done.
 * So the crashes come first, and it notes in the log which ones it has shown.
 */
export function briefText({ checks, health: { action } }) {
  const machine = checks.filter(check => !check.ok && check.blocking !== false).map(({ name, detail, fix }) => ({ what: `${name}: ${detail}.`, fix }));
  const all = [...action, ...machine], lines = all.slice(0, all.length > 5 ? 4 : 5), shown = lines.flatMap(({ crash }) => crash ?? []);
  if (shown.length) quietly(() => append({ at: new Date().toISOString(), kind: 'look', shown }));
  return [...lines.map(({ what, fix }) => `${tilde(what)} Fix: ${fix}`.replace(/\s*\n\s*/g, ' ')),
    ...(all.length > lines.length ? [`and ${all.length - lines.length} more: capcutctl preflight`] : [])];
}

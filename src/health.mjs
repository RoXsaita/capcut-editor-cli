/**
 * What `capcutctl preflight` says beside its machine check: what failed in the last 7 days, how the exports
 * went, and what needs a hand now. It reads the log, the export lock, the staged copies and the free disk space.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shq } from './cli.mjs';
import { STAGE_OF, STAGE_RENAMED, activeStage, readJson } from './core.mjs';
import { processStart } from './export-guard.mjs';
import { DAY, append, quietly, readLog, stateFile } from './run-log.mjs';
import { stageRoot } from './stage.mjs';

const STAGE_DAYS = 3, FREE_GB = 10;      // CapCut needs 5 GB for an export, and one edit can take the rest

/** The home folder has the name of the user, and people paste these lines. A fix keeps it: it is a command to run. */
export function tilde(text) {
  const home = path.resolve(os.homedir()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${home}(?![\\w.-]*\\w)`, 'g'), '~');      // `ann2` is another folder than `ann`
}

/** The same failure again: a crash by its place, else by the code, else by what it said. */
function grouped(lines) {
  const groups = new Map();
  for (const { code = null, kind, where, msg, fix, cmd, at } of lines) {
    const same = (kind === 'crash' && where) || code || msg || kind, seen = groups.get(same) || { count: 0, commands: [] };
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
  return !lock || started(lock.pid) === lock.started ? []
    : [{ what: `An export of "${lock.project}" died and left its lock.`, fix: 'capcutctl close' }];
}

function oldStages(now) {
  return quietly(() => fs.readdirSync(stageRoot()), []).flatMap(name => quietly(() => {
    const stage = path.join(stageRoot(), name), { live, startedAt } = readJson(path.join(stage, STAGE_OF));
    const days = Math.floor((now - Math.max(Date.parse(startedAt), fs.statSync(path.join(stage, 'draft_info.json')).mtimeMs)) / DAY);
    if (!(days >= STAGE_DAYS)) return [];
    // The edits can exist only in the copy, so no advice here deletes it. And a new project that has the old
    // name of the staged one does not count: `stage commit` finds no stage there.
    const project = path.basename(live), idle = `Nobody has touched the staged copy of "${project}" for ${days} days`;
    return [quietly(() => activeStage(live)) ? { what: `${idle}.`, fix: `capcutctl stage commit --project ${shq(project)}` }
      : { what: `${idle}, and no project belongs to it. Only ${stage} has its edits.`, fix: STAGE_RENAMED }];
  }, []));
}

function littleDisk(statfs) {
  const free = quietly(() => { const disk = statfs(os.homedir()); return disk.bavail * disk.bsize / 1e9; });
  return free == null || free >= FREE_GB ? [] : [{ what: `Only ${free.toFixed(1)} GB of disk space is free.`, fix: 'make room; an export stops below 5 GB' }];
}

/** The crashes after the last look, by their place in the file: a run that began before the look can end after it. */
function newCrashes(log) {
  const fresh = log.slice(log.findLastIndex(line => line.kind === 'look') + 1).filter(line => line.kind === 'crash');
  return grouped(fresh).map(({ count, commands, code, msg, where }) => ({ crash: true,
    what: `capcutctl ${commands.join(', ')} crashed${count > 1 ? ` ${count} times` : ''}: ${code ? `${code} ` : ''}${msg}`,
    fix: `repair the tool${where ? ` at src/${where}` : ''}` }));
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
 * So the crashes come first, and it notes in the log that it looked.
 */
export function briefText({ checks, health: { action } }) {
  const machine = checks.filter(check => !check.ok && check.blocking !== false).map(({ name, detail, fix }) => ({ what: `${name}: ${detail}.`, fix }));
  const lines = [...action, ...machine].map(({ what, fix }) => `${tilde(what)} Fix: ${fix}`.replace(/\s*\n\s*/g, ' '));
  if (action.some(item => item.crash)) quietly(() => append({ at: new Date().toISOString(), kind: 'look' }));
  return lines.length > 5 ? [...lines.slice(0, 4), `and ${lines.length - 4} more: capcutctl preflight`] : lines;
}

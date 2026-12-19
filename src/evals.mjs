/**
 * `capcutctl evals` — score the pipeline on the creator's past corrections.
 *
 * An eval is one correction made into a test: a known input, the command that handles it, and
 * the result the creator asked for. "Say gidir, not qadar" becomes: run the spelling tool on
 * the word, expect the spelling he chose. "Never the hyped voice" becomes: run the voice tool
 * with the hyped setting, expect it to refuse. When a tool changes, the evals say at once
 * whether an old correction came back.
 *
 * Cases live in `<user dir>/evals/cases.json` (or --cases FILE); they are personal, never in
 * the repo. Shape:
 *
 *   { "cases": [ { "id": "spell-gidir", "rule": "pronunciation", "source": "his note, 16 Dec",
 *                  "run": ["python3", "/path/spell.py", "apply", "قدر"], "stdin": "", "env": {},
 *                  "expect": { "exit": 0, "stdout": "گِدِر", "stdoutIncludes": "…", "stderrIncludes": "…" } } ] }
 *
 * `expect.exit` may be a number or "nonzero". Every key given must hold. `--record` appends
 * the score to `<user dir>/evals/history.jsonl`, so the score can be read over time.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { userDir } from './profile.mjs';

class EvalsError extends Error {
  constructor(message) { super(message); this.name = 'CapcutError'; this.code = 'EVALS_INVALID'; this.exitCode = 2; }
}

export const evalsDir = () => path.join(userDir(), 'evals');
export const casesPath = (file = null) => path.resolve(file || path.join(evalsDir(), 'cases.json'));

export function loadCases(file = null) {
  const where = casesPath(file);
  if (!fs.existsSync(where)) throw new EvalsError(`no eval cases at ${where} (write your corrections there; see the evals help)`);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(where, 'utf8')); }
  catch (error) { throw new EvalsError(`could not read ${where}: ${error.message}`); }
  const cases = Array.isArray(raw) ? raw : raw.cases;
  if (!Array.isArray(cases) || !cases.length) throw new EvalsError(`${where} has no cases`);
  const ids = new Set();
  for (const c of cases) {
    if (!c || !c.id || !Array.isArray(c.run) || !c.run.length || !c.expect || typeof c.expect !== 'object') {
      throw new EvalsError(`every case needs id, run (a list) and expect: ${JSON.stringify(c).slice(0, 120)}`);
    }
    if (ids.has(c.id)) throw new EvalsError(`case id ${c.id} is used twice`);
    ids.add(c.id);
  }
  return { file: where, cases, sha: crypto.createHash('sha256').update(fs.readFileSync(where)).digest('hex').slice(0, 12) };
}

const clean = s => String(s ?? '').normalize('NFC').trim();

/** Judge one finished run against a case's expect. Pure. */
export function judge(expect, { status, stdout, stderr, error }) {
  const misses = [];
  if (error) misses.push(`did not run: ${error.code || error.message}`);
  if (expect.exit === 'nonzero' ? status === 0 : expect.exit != null && status !== expect.exit) misses.push(`exit ${status}, wanted ${expect.exit}`);
  if (expect.stdout != null && clean(stdout) !== clean(expect.stdout)) misses.push(`printed "${clean(stdout).slice(0, 80)}", wanted "${clean(expect.stdout)}"`);
  for (const [key, have] of [['stdoutIncludes', stdout], ['stderrIncludes', stderr]]) {
    const want = [expect[key]].flat().filter(Boolean);
    for (const w of want) if (!clean(have).includes(clean(w))) misses.push(`${key === 'stdoutIncludes' ? 'output' : 'stderr'} lacks "${w}"`);
  }
  return misses;
}

export function runEvals({ file = null, spawn = spawnSync, env = process.env } = {}) {
  const { file: where, cases, sha } = loadCases(file);
  const results = cases.map(c => {
    const [cmd, ...args] = c.run;
    const r = spawn(cmd, args, { input: c.stdin || '', encoding: 'utf8', env: { ...env, ...(c.env || {}) },
      timeout: (c.timeoutSeconds || 120) * 1000, maxBuffer: 32 * 1024 * 1024 });
    const misses = judge(c.expect, r);
    return { id: c.id, rule: c.rule || 'other', source: c.source || null, ok: !misses.length, misses };
  });
  const byRule = {};
  for (const r of results) {
    byRule[r.rule] ??= { passed: 0, total: 0 };
    byRule[r.rule].total += 1;
    if (r.ok) byRule[r.rule].passed += 1;
  }
  const passed = results.filter(r => r.ok).length;
  return { file: where, casesSha: sha, passed, total: results.length, score: Math.round((passed / results.length) * 1000) / 10, byRule, results };
}

export function recordEvals(report) {
  const dir = evalsDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'history.jsonl');
  const line = { at: new Date().toISOString(), score: report.score, passed: report.passed, total: report.total,
    byRule: report.byRule, failed: report.results.filter(r => !r.ok).map(r => r.id), casesSha: report.casesSha };
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  return file;
}

export function evalsText(report) {
  const lines = [`evals: ${report.passed}/${report.total} (${report.score}%)  ${report.file}`];
  for (const [rule, s] of Object.entries(report.byRule)) lines.push(`  ${s.passed === s.total ? 'ok  ' : 'MISS'} ${rule.padEnd(18)} ${s.passed}/${s.total}`);
  for (const r of report.results.filter(x => !x.ok)) lines.push(`  MISS ${r.id}${r.source ? ` (${r.source})` : ''}: ${r.misses.join('; ')}`);
  if (report.recorded) lines.push(`  recorded in ${report.recorded}`);
  return lines.join('\n');
}

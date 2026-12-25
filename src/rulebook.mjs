/**
 * The rulebook — the creator's own corrections, made into checks.
 *
 * A creator gives the same note more than once when it lives only as text in a chat. The
 * rulebook turns each note into one of three things the gate can act on:
 *
 *   - `forbiddenText`: words that must never be on screen (a private email, a phone number, a
 *     family name). Every text in the draft is matched; an X-rayed export also has its
 *     transcript matched. A hit is a FAIL.
 *   - `checks`: commands the creator already trusts (a spelling gate, an every-frame OCR scan).
 *     Each runs at `draft` (every `gate`) or `export` (only when an exported video is known) and
 *     FAILs (or WARNs) on a non-zero exit. A command that cannot run FAILs too: a check that did
 *     not run is never a pass. One that needs the film is only listed, as a note, while there is no
 *     film. One with `blocks: true` stops the export itself: exit 1 refuses the film, exit 2 or 3
 *     says that the check could not judge it.
 *   - `checklist`: the notes code cannot judge ("the twin's outfit matches the real clips").
 *     The gate prints them as `eye` lines for the hand-off; they never block.
 *
 * The file is `<user dir>/rulebook.json` (see profile.mjs userDir), or `$CAPCUTCTL_RULEBOOK`,
 * or `--rulebook FILE`. It is personal and never part of the repo; the shape is in
 * presets/rulebook.template.json. No file means no rulebook checks, and the gate says so.
 *
 * In a check's `run`, `{video}` is the exported file, `{project}` the project folder and
 * `{captions}` a temp file holding the caption text in time order. A check that names none of them gets
 * that text as its input. The others get no input: ffmpeg would take the words for its keys, and end at a
 * "q". The checks run side by side, and beside the X-ray of the film: its folder is not ready for them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userDir } from './profile.mjs';
import { isCaptionTrack } from './captions.mjs';
import { ending, runAside } from './native.mjs';

const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

class RulebookError extends Error {
  constructor(message) { super(message); this.name = 'CapcutError'; this.code = 'RULEBOOK_INVALID'; this.exitCode = 2; }
}

export const rulebookPath = (file = null) => path.resolve(file
  || String(process.env.CAPCUTCTL_RULEBOOK || '').trim()
  || path.join(userDir(), 'rulebook.json'));

/** Read and check the rulebook. Returns null when there is none. A broken file throws. */
export function loadRulebook({ file = null } = {}) {
  const where = rulebookPath(file);
  if (!fs.existsSync(where)) {
    // A path someone named (flag or env) that is gone is an error, never "no rulebook".
    if (file || String(process.env.CAPCUTCTL_RULEBOOK || '').trim()) throw new RulebookError(`no rulebook at ${where}`);
    return null;
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(where, 'utf8')); }
  catch (error) { throw new RulebookError(`could not read rulebook ${where}: ${error.message}`); }
  if (!isObject(raw)) throw new RulebookError(`rulebook ${where} must be a JSON object`);
  const list = key => {
    const v = raw[key] ?? [];
    if (!Array.isArray(v)) throw new RulebookError(`rulebook ${key} must be a list`);
    return v;
  };
  const forbiddenText = list('forbiddenText').map(t => (typeof t === 'string' ? { text: t } : t));
  for (const t of forbiddenText) {
    if (!isObject(t) || typeof t.text !== 'string' || !t.text.trim()) throw new RulebookError('every forbiddenText entry needs a text');
  }
  const checks = list('checks');
  const ids = new Set();
  for (const c of checks) {
    if (!isObject(c) || !c.id || !Array.isArray(c.run) || !c.run.length) throw new RulebookError('every check needs an id and a run list');
    if (ids.has(c.id)) throw new RulebookError(`check id ${c.id} is used twice`);
    ids.add(c.id);
    c.on ??= 'draft';
    c.level ??= 'FAIL';
    if (!['draft', 'export'].includes(c.on)) throw new RulebookError(`check ${c.id}: on must be draft or export`);
    c.blocks ??= false;
    if (typeof c.blocks !== 'boolean') throw new RulebookError(`check ${c.id}: blocks must be true or false`);
    if (c.blocks && c.on !== 'export') throw new RulebookError(`check ${c.id}: only an export check can block an export`);
    if (!['FAIL', 'WARN'].includes(c.level)) throw new RulebookError(`check ${c.id}: level must be FAIL or WARN`);
  }
  const checklist = list('checklist').map(x => (typeof x === 'string' ? { text: x } : x));
  for (const x of checklist) {
    if (!isObject(x) || typeof x.text !== 'string' || !x.text.trim()) throw new RulebookError('every checklist entry needs a text');
  }
  return { file: where, forbiddenText, checks, checklist };
}

const DIGITS = { '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9,
  '۰': 0, '۱': 1, '۲': 2, '۳': 3, '۴': 4, '۵': 5, '۶': 6, '۷': 7, '۸': 8, '۹': 9 };

/** Lower case, NFKC, Eastern digits as ASCII, no Arabic marks or tatweel, single spaces. */
export function normText(s) {
  return String(s || '').normalize('NFKC').replace(/[٠-٩۰-۹]/g, d => DIGITS[d])
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Forbidden terms found in a list of texts. A term of 6+ digits (a phone number) matches the
 * digits of the text with spaces, dashes, dots and brackets removed, so "+00 600-1…" is found
 * however it is written. Any other term matches as a whole word (no letter or digit right before
 * or after it, any script), so "Doe" does not hit "does"; `"match": "substring"` drops that.
 */
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = w => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(w)}(?![\\p{L}\\p{N}])`, 'u');

/** The X-ray's transcript, or null when it is missing or unreadable (a half-written file must not crash a gate). */
export function readSpeech(file) {
  try { return file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch { return null; }
}

export function forbiddenHits(texts, terms) {
  const out = [];
  for (const term of terms) {
    const want = normText(term.text);
    const digits = want.replace(/[\s().+-]/g, '');
    const phone = /^\d{6,}$/.test(digits);
    for (const item of texts) {
      const have = normText(item.text);
      const hit = phone ? have.replace(/[\s().+-]/g, '').includes(digits)
        : term.match === 'substring' ? have.includes(want) : wordRe(want).test(have);
      if (hit) out.push({ term: term.label || term.text, text: item.text, t: item.t ?? null, where: item.where || null });
    }
  }
  return out;
}

const S = us => Math.round((us || 0) / 1e4) / 100;

function materialText(m) {
  try { return JSON.parse(m.content || '{}').text || ''; } catch { return m.content || ''; }
}

const safeIsCaption = (doc, track) => { try { return Boolean(isCaptionTrack(doc, track)); } catch { return false; } };

/** Every text in the draft with its first time on the timeline. */
export function draftTexts(doc) {
  const byId = new Map((doc.materials?.texts || []).map(m => [m.id, m]));
  const seen = new Set();
  const out = [];
  for (const track of doc.tracks || []) {
    for (const s of track.segments || []) {
      const m = byId.get(s.material_id);
      if (!m) continue;
      seen.add(m.id);
      out.push({ t: S(s.target_timerange?.start), text: materialText(m), where: `text on track "${track.name || track.type}"`, caption: safeIsCaption(doc, track) });
    }
  }
  for (const m of byId.values()) if (!seen.has(m.id)) out.push({ t: null, text: materialText(m), where: 'unused text material' });
  return out.sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9));
}

const NAMED = /\{(video|project|captions)\}/;
const fill = (arg, vars) => String(arg).replaceAll(new RegExp(NAMED, 'g'), (_, k) => vars[k] ?? '');
/** A long output from both sides: a finding comes first, the reason of a crash last. */
const brief = (s, n = 400) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n / 2)} … ${t.slice(-n / 2)}` : t; };

/**
 * Run one check: { ok, message }. `notRun` = no answer about the film: the program is missing (Python gives 2
 * for its script, a shell 126 or 127), was stopped, crashed or ran out of time, or says itself that it could
 * not check (2 or 3).
 */
async function runCheck(check, vars, env) {
  const [cmd, ...args] = check.run.map(a => fill(a, vars));
  const input = check.run.some(a => NAMED.test(a)) ? 'ignore' : fs.openSync(vars.captions, 'r');
  const r = await runAside(cmd, args, { timeoutMs: (check.timeoutSeconds || 900) * 1000, env, input });
  if (input !== 'ignore') fs.closeSync(input);
  if (r.error) return { ok: false, notRun: true, message: `could not run ${cmd}: ${r.error.code || r.error.message} (a check that did not run is not a pass)` };
  const said = brief(r.stderr || r.stdout);
  if (r.status === 0) return { ok: true, message: said ? brief(said, 160) : 'passed' };
  return { ok: false, notRun: Boolean(r.signal) || [2, 3, 126, 127].includes(r.status) || /^(Traceback |Node\.js v\d)/m.test(r.stderr),
    message: `exit ${r.status}${r.signal ? ` (${r.signal})` : ''}: ${said || 'no output'}` };
}

/** The words of the captions in time order, or of every text when the draft has no caption track. */
function captionWords(doc) {
  const texts = draftTexts(doc).filter(x => x.t != null);
  return [texts.filter(x => x.caption), texts].map(list => list.map(x => x.text).join(' ').trim()).find(Boolean) || '';
}

/**
 * Ask these checks of the rulebook about a film or a draft: id → { ok, message, notRun }. They only read,
 * so they run side by side. `name` is the name that a film will get while it still has a temporary one:
 * a check finds it as CAPCUTCTL_EXPORT_NAME, for its own list of approved exceptions.
 */
export async function askChecks(checks, { doc, projectDir = null, video = null, name = null }) {
  if (!checks.length) return new Map();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-rulebook-')), captions = path.join(dir, 'captions.txt');
  return ending(async () => {
    fs.writeFileSync(captions, `${captionWords(doc)}\n`);
    const vars = { video: video ? path.resolve(video) : '', project: projectDir ? path.resolve(projectDir) : '', captions };
    const env = { ...process.env, ...(video ? { CAPCUTCTL_EXPORT_NAME: name || path.basename(video) } : {}) };
    return new Map(await Promise.all(checks.map(async c => [c.id, await runCheck(c, vars, env)])));
  }, () => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * Add the rulebook's checks to a gate report (call finaliseReport after). `video` is the
 * exported file when one is known; export-stage checks are listed as not run without it.
 * `speech` is the export transcript ({ words: [{ word, start }] }) when the X-ray has one.
 * `answers` holds what some checks have said about this film already: none is asked twice.
 */
export async function applyRulebook(report, { doc, projectDir = null, rulebook = undefined, file = null, video = null, speech = null, answers = new Map() } = {}) {
  const add = (id, level, ok, message) => report.checks.push({ id, level, ok, message, value: null, target: null });
  let book = rulebook;
  if (book === undefined) {
    // A broken rulebook FAILs the gate instead of throwing: an export must still get its record.
    try { book = loadRulebook({ file }); }
    catch (error) { add('rulebook', 'FAIL', false, `${error.message}: fix the file, or pass --no-rulebook`); return report; }
  }
  // Export checks need this project's own export, on disk.
  const foreign = report.checks.some(c => c.id === 'xray-draft' && !c.ok && c.level === 'FAIL');
  let videoProblem = null;
  if (video && foreign) { videoProblem = 'the X-ray is of another project\'s export'; video = null; }
  else if (video && !fs.existsSync(video)) { videoProblem = `the exported video is not on disk (${video})`; video = null; }
  const stage = video ? 'export' : 'draft';
  if (!book) {
    // Not a check: a creator without a rulebook has nothing to be told off for. The scope line says it.
    report.rulebook = { file: null, note: `no rulebook at ${rulebookPath()}: your own corrections are not checked (presets/rulebook.template.json shows the shape)` };
    return report;
  }
  report.rulebook = { file: book.file, stage };
  const texts = draftTexts(doc);
  if (book.forbiddenText.length) {
    const spoken = (speech?.words || []).map(w => ({ t: w.start ?? null, text: w.word, where: 'spoken in the export' }));
    const spokenText = spoken.length ? [{ t: spoken[0].t, text: spoken.map(w => w.text).join(' '), where: 'spoken in the export' }] : [];
    const hits = forbiddenHits([...texts, ...spokenText], book.forbiddenText);
    add('rule:forbidden-text', 'FAIL', !hits.length, hits.length
      ? `${hits.length} forbidden term(s): ${hits.slice(0, 4).map(h => `"${h.term}" in ${h.where}${h.t != null ? ` at ${h.t}s` : ''}`).join('; ')} — remove it from the draft or re-cut the footage`
      : `none of ${book.forbiddenText.length} forbidden term(s) in ${texts.length} draft text(s)${spoken.length ? ' or the export transcript' : ''}`);
  }
  const unseen = video ? [] : book.checks.filter(c => c.on === 'export' || c.run.some(a => String(a).includes('{video}')));
  const left = book.checks.filter(c => !unseen.includes(c) && !answers.has(c.id));
  const said = new Map([...answers, ...await askChecks(left, { doc, projectDir, video })]);
  for (const check of book.checks) {
    if (unseen.includes(check)) {
      if (videoProblem) add(`rule:${check.id}`, 'FAIL', false, `export check not run: ${videoProblem}`);
      else add(`rule:${check.id}`, 'NOTE', false, 'export check, not run on a draft-only gate (it runs on export or gate --xray)');
      continue;
    }
    const { ok, message } = said.get(check.id);
    add(`rule:${check.id}`, check.level, ok, `${check.why ? `${check.why} — ` : ''}${message}`);
  }
  for (const [i, item] of book.checklist.entries()) {
    report.checks.push({ id: `eye:${item?.id || i + 1}`, level: 'CHECK', ok: false, message: typeof item === 'string' ? item : String(item?.text ?? ''), value: null, target: null });
  }
  return report;
}

/**
 * The tool's own record of the runs that ended badly: ~/.capcutctl/log.jsonl, one line per run. For
 * `export` also the good runs, so that the share that fails is known. health.mjs reads it back.
 *
 * There is one hook, in bin/capcutctl.mjs. A normal return, a thrown error, and an exit code that a command
 * set when it printed a FAIL, all end in the `exit` event of the process. A signal, a kill or a power cut
 * does not. So a run keeps a small file run-PID.json while it works, and the next command writes the line
 * of a run that left its file behind. A signal listener would be wrong: Node cannot call it while a command
 * waits in spawnSync, and a program that listens no longer stops by itself, so Ctrl-C would be dead.
 *
 * Only the tool's own words go into the log (see `why`). And the log never breaks a command: what goes
 * wrong in here goes wrong in silence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSystemErrorMap } from 'node:util';
import { HELP, rawValueArg } from './cli.mjs';
import { COMMAND_DOCS } from './command-docs.mjs';
import { pidAlive, readJson, sha256, withProjectLock } from './core.mjs';
import { STATE_DIR, notNow } from './native.mjs';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const HALF = 512 * 1024;                 // the log is two files of about this size at most
export const DAY = 86_400_000;
export const stateFile = name => path.join(STATE_DIR(), name);
export const quietly = (work, otherwise = null) => { try { return work(); } catch { return otherwise; } };

/**
 * What kind of end it was. Each kind asks for something else, so they are never added up:
 *   ok       an export that gave its file
 *   verdict  the command did its work and its answer is no: a gate or a check that says FAIL. Also a
 *            Python tool (cut, qa, find, xray, preview): it prints its reason on the terminal itself
 *   busy     the call was right and the moment was not: CapCut is open, another write or export runs
 *   usage    the call was wrong: an unknown option, a missing value. Many of one kind = a bad name
 *   refused  the tool stopped and named the reason
 *   crash    an error that nobody named, a TypeError or a raw ENOENT. It is always a fault of this
 *            tool, so it is the one kind that makes `preflight --brief` speak
 *   killed   stopped from outside: Ctrl-C, a time limit, a power cut
 */
const BUSY = /^(CAPCUT_RUNNING|LOCKED|STAGE_UNSTABLE)$/;       // and each stop of an export with exit 3
const USAGE = /^(UNKNOWN|BAD|UNSUPPORTED)_|_(ARGS|SUBCOMMAND)$|(TRACK|SELECTOR|BRIEF)_REQUIRED$|^(MISSING_PROJECT|FLAG_TAKES_NO_VALUE|DUPLICATE_FLAG|MULTIPLE_SEGMENTS)$/;
const NO_CODE = 'CAPCUTCTL_ERROR';       // a refusal without a code of its own: about the call when it names an option
function kindOf(error, exit) {
  if (!error) return exit === 0 ? 'ok' : exit > 128 ? 'killed' : 'verdict';
  if (error.name !== 'CapcutError') return 'crash';
  if (BUSY.test(error.code) || notNow(error.code)) return 'busy';
  return USAGE.test(error.code) || (error.code === NO_CODE && /--[a-z]|positional/.test(error.message)) ? 'usage' : 'refused';
}

/** Call it once, before the command starts. Give the function it returns the error that ended the run. */
export function watchRun(argv) {
  const began = Date.now(), marker = stateFile(`run-${process.pid}.json`);
  // Without a working folder (it was deleted) no name can be read. Then the line has no mark for the project.
  const run = { at: new Date(began).toISOString(), cmd: commandOf(argv), project: quietly(() => projectOf(argv)) ?? undefined };
  let error = null;
  const failed = thrown => { error = thrown; };
  quietly(() => { fs.mkdirSync(STATE_DIR(), { recursive: true }); buryKilled(); fs.writeFileSync(marker, JSON.stringify(run), { mode: 0o600 }); });
  process.on('uncaughtExceptionMonitor', failed);
  process.on('exit', exit => {
    quietly(() => fs.unlinkSync(marker));
    const kind = kindOf(error, exit);
    if (kind === 'ok' && (run.cmd !== 'export' || argv.includes('--help'))) return;
    if (kind === 'verdict' && run.cmd === 'preflight') return;      // it reads this log; its own answer is no news
    // The words of the command itself may stay in the message. A command that is none can be a name.
    const typed = argv.slice(run.cmd === '?' ? 0 : run.cmd.split(' ').length);
    // `why` cannot search for a text that is too long for a pattern. A line without the message is still a line.
    quietly(() => append({ ...run, kind, ...(error && quietly(() => why(error, typed, kind), { code: error.code })),
      exit, secs: Math.round((Date.now() - began) / 100) / 10, v: version() }));
  });
  return failed;
}

/** Whoever takes the file of a dead run away writes its line, so two commands never write it twice. */
function buryKilled() {
  for (const name of fs.readdirSync(STATE_DIR())) {
    const pid = Number(/^run-(\d+)\.json$/.exec(name)?.[1]);
    if (!pid) continue;
    const run = quietly(() => readJson(stateFile(name)));
    // Our own number, or a file from yesterday: the number belongs to another program by now.
    const reused = pid === process.pid || Date.now() - Date.parse(run?.at) > DAY;
    if (reused || !pidAlive(pid)) quietly(() => { fs.unlinkSync(stateFile(name)); if (run) append({ ...run, kind: 'killed' }); });
  }
}

/**
 * One write per line, so the lines of two commands never mix. The line break comes first: a line that was cut
 * off (full disk, power cut) does not take the next one with it.
 */
export function append(line) {
  const file = stateFile('log.jsonl');
  const full = () => fs.statSync(file, { throwIfNoEntry: false })?.size > HALF;
  // Two commands can find the file full at once. Under the lock the second one looks again: else it
  // would put the new, short file over the half that the first one has just put aside.
  if (full()) quietly(() => withProjectLock(STATE_DIR(), () => full() && fs.renameSync(file, stateFile('log.1.jsonl')), { waitMs: 0 }));
  fs.appendFileSync(file, `\n${JSON.stringify(line)}`, { mode: 0o600 });
}

/** Every line that can be read, oldest first. A broken one (full disk, power cut) is passed over. */
export function readLog() {
  return ['log.1.jsonl', 'log.jsonl'].flatMap(name => quietly(() => fs.readFileSync(stateFile(name), 'utf8'), '').split('\n'))
    .map(text => quietly(() => JSON.parse(text))).filter(line => typeof line?.at === 'string');
}

/** The command and its subcommand, when they are words of the help text. A name typed there stays out. */
function commandOf([command = 'help', sub = '']) {
  if (!Object.hasOwn(COMMAND_DOCS, command)) return '?';
  return /^[a-z][a-z-]*$/.test(sub) && new RegExp(`\\n  capcutctl ${command} ${sub}(?![\\w-])`).test(HELP) ? `${command} ${sub}` : command;
}

/** Enough to see the same project again, not enough to read its name. */
function projectOf(argv) {
  const name = rawValueArg(argv, '--project') ?? rawValueArg(argv, '--into');
  return name ? sha256(path.basename(path.resolve(name))).slice(0, 8) : undefined;
}

/** Which copy of the tool ran: the commit of a git checkout, else the version of the package. */
function version() {
  const git = name => fs.readFileSync(path.join(SRC, '..', '.git', name), 'utf8').trim();
  return quietly(() => { const head = git('HEAD'); return (head.startsWith('ref: ') ? git(head.slice(5)) : head).slice(0, 7); })
    ?? quietly(() => readJson(path.join(SRC, '..', 'package.json')).version);
}

const WORD = /[^\s!-,./:-@[-^`{-~]+/gu;   // what stands between spaces and punctuation; `-` and `_` belong to it
// A path, spaces in it or not: all folders up to the last slash, then all up to the extension, or else one word.
const PATH = /(?<![\w.…])~?\/+(?=\S)(?:[^\n/]*[^\s/]\/+)*(?:[^\n/]*?\.[a-z][a-z\d]{1,3}(?![a-z\d])|\S*)/gi;
const JS_SAYS = 'Cannot read properties of undefined null reading setting is not a function iterable defined Assignment to constant variable Maximum call stack size exceeded';

/**
 * Why it failed, in the tool's own words. A message can hold a project name, a path, a spoken word or
 * a piece of a file, with quotes or without. So the rule is the other way round: a word stays only
 * when it stands in our source around the places that threw, or is the name of an option. No number
 * stays: it can be a date, a price or a telephone number of the user.
 * Text in "double quotes" stays only when the source has it with the quotes; JavaScript itself uses single ones.
 */
function why(error, args, kind) {
  const places = [...String(error?.stack).matchAll(/^ +at .*\/src\/([\w-]+\.mjs):(\d+):\d+\)?$/gm)].slice(0, 5);
  const source = places.map(([, name, line]) => quietly(() => fs.readFileSync(path.join(SRC, name), 'utf8')
    .split('\n').slice(Math.max(0, line - 13), Number(line) + 12).join('\n'), '')).join('\n');
  const system = [getSystemErrorMap().get(error?.errno)?.[1], String(error?.syscall).split(' ')[0]];
  const known = new Set([JS_SAYS, ...system, source].join(' ').match(WORD));
  const code = error?.code === NO_CODE ? undefined : error?.code;
  let text = String(error?.message ?? error);
  if (text.startsWith(`${code}: `)) text = text.slice(code.length + 2);
  // A name can be made of words that stay. So what was typed goes first, as a whole. A message can also show only
  // the file name of a path, or one part of a list.
  const typed = new Set(args.map(arg => arg.replace(/^--[^=]*=?/, ''))
    .flatMap(value => [value, path.basename(value), ...value.split(',').map(part => part.trim())]).filter(value => value.length > 3));
  for (const value of [...typed].sort((a, b) => b.length - a.length)) {      // whole: a project "project" is not in `--project`
    text = text.replace(new RegExp(`(?<![\\w-])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), '…');
  }
  text = text.slice(0, 2000)
    .replace(/"([^"]*)"|(?<![\p{L}\p{N}])'([^']*)'(?![\p{L}\p{N}])/gu, (all, a, b) => (source.includes(a == null ? b : all) ? all : '…'))
    .replace(PATH, '…')
    .replace(WORD, word => ((known.has(word) && !/^\d/.test(word)) || /^--[a-z][a-z-]*$/.test(word) ? word : '…'))
    .replace(/…(?:[^\p{L}\p{N}…]*…)+/gu, '…');
  return { code, msg: text.slice(0, 200), fix: /`(capcutctl [^`]+)`/.exec(text)?.[1],
    where: kind === 'crash' && places[0] ? `${places[0][1]}:${places[0][2]}` : undefined };
}

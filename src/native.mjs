/**
 * The Swift programs: the bridge to CapCut's own window (native/export.swift, decisions in native/flow.swift)
 * and the readers of text and faces in a picture (tools/vision).
 *
 * Each is compiled once per version of its source and then starts in no time: running it through the
 * `swift` interpreter cost a second or two on every call.
 *
 * Also what every part of an export shares: how it stops, a clock that stands still while the Mac
 * sleeps, and programs that end when this one ends.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CapcutError } from './core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Where this Mac's own state lives: the export lock, the built bridge, failure reports. */
export const STATE_DIR = () => process.env.CAPCUTCTL_STATE_DIR || path.join(os.homedir(), '.capcutctl');
const BRIDGE_SOURCES = ['flow.swift', 'export.swift'].map(name => path.join(HERE, 'native', name));

// What a stop means for the next call: [exit code, next step]. 3 = not now: the same call works later. 6 = the same
// call gives the same answer: a check refused the film, or a person has to look at CapCut. All others: 2.
// The next step is for the stops of the bridge that only say what it saw.
const AGAIN = 'Nothing was exported. Export again.', BY_HAND = 'If it says this twice, open the project once by hand in CapCut and close it.';
const STOPS = {
  EXPORT_BUSY: [3], EXPORT_SCREEN_RECORDED: [3], EXPORT_CAPCUT_IN_USE: [3], EXPORT_BUILD_RUNNING: [3],
  EXPORT_POINT_OCCLUDED: [3], EXPORT_FOCUS_LOST: [3], EXPORT_SESSION_LOCKED: [3, 'Nothing was exported. Run the same export later.'],
  EXPORT_BLOCKED: [6], EXPORT_NOT_OFFERED: [6], EXPORT_WINDOW_IN_WAY: [6],
  EXPORT_APP_CLOSED: [2, AGAIN], EXPORT_NAME_NOT_SET: [2, AGAIN], EXPORT_STAGE_EXISTS: [2, AGAIN],
  EXPORT_HOME_UNAVAILABLE: [2, `${AGAIN} ${BY_HAND}`], EXPORT_PROJECT_NOT_OPENED: [2, `${AGAIN} ${BY_HAND}`],
  EXPORT_DIALOG_MISSING: [2, `${AGAIN} ${BY_HAND}`], EXPORT_NOT_STARTED: [2, `${AGAIN} ${BY_HAND}`],
  EXPORT_WRONG_PROJECT: [2, `Export again. ${BY_HAND}`],
  EXPORT_PROJECT_NOT_ON_HOME: [2, 'Nothing was exported. Look for the project in CapCut: its card needs the name of its folder. Then export again.'],
};
export const notNow = code => STOPS[code]?.[0] === 3;
export const nextStep = code => STOPS[code]?.[1];
/** The code leads the message too, so a caller matching the text keeps working. */
export function stop(code, message, details) { throw new CapcutError(`${code}: ${message}`, { code, exitCode: STOPS[code]?.[0] || 2, details }); }

let awake = 0, looked = null;
/**
 * Milliseconds that this Mac was awake since the first call: the clock for every limit of an export.
 * Node's own clocks go on while the lid is closed, so between two looks at most 2 s count.
 */
export function awakeNow() {
  const now = performance.now();
  if (looked === null) setInterval(awakeNow, 1000).unref();
  else awake += Math.min(now - looked, 2000);
  looked = now;
  return awake;
}

const toEnd = [];                // what has to end with this process, newest last
const endAll = signal => { while (toEnd.length) try { toEnd.pop()(signal); } catch { /* the next one has to end too */ } };
const atExit = () => endAll();
const listen = on => { for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process[on](signal, interrupted); process[on]('exit', atExit); };
function interrupted(signal) {
  process.stderr.write(`stopping (${signal}): what this command opened is closed first\n`);
  endAll(signal);
  listen('off');
  process.kill(process.pid, signal);        // now it does what it always does
}
/**
 * Run `work`, then `end`: also when Ctrl-C, a SIGTERM or an error ends this process in the middle.
 * `end` gets the signal, if there was one: then somebody stopped the work, and wants nothing of it.
 * Only for work that waits asynchronously: Node hears no signal inside spawnSync.
 */
export async function ending(work, end) {
  if (toEnd.push(end) === 1) listen('on');
  try { return await work(); }
  finally {
    if (toEnd.includes(end)) { toEnd.splice(toEnd.indexOf(end), 1); end(); }
    if (!toEnd.length) listen('off');
  }
}

/**
 * Run a program beside other work. It ends when this process ends, and `timeoutMs` counts only while the
 * Mac is awake. `input` is an open file; without one it gets no input. Never rejects: { status, signal,
 * stdout, stderr, error }. That is `run`, for a caller who has to know in the middle what it has said so far.
 */
export async function runAside(command, args, { timeoutMs, env, input = 'ignore', run = {} } = {}) {
  const failed = (code, how) => { run.error ||= Object.assign(new Error(`${path.basename(command)} ${how}`), { code }); };
  let child, until = awakeNow() + timeoutMs;
  Object.assign(run, { status: null, signal: null, stdout: '', stderr: '', error: null });
  try { child = spawn(command, args, { env, stdio: [input, 'pipe', 'pipe'] }); }
  catch (error) { return Object.assign(run, { error }); }          // a script without "#!", or a program for another processor
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', data => {
    if (run.error) return;
    run[name] += data;
    if (run[name].length > 64 * 2 ** 20) { failed('ENOBUFS', 'printed more than 64 MB'); until = 0; }
  });
  child.on('error', error => { run.error ||= error; });
  const limit = setInterval(() => {
    const over = awakeNow() - until;
    if (over < 0) return;
    failed('ETIMEDOUT', `did not end within ${timeoutMs / 1000} s`);
    child.stdout.destroy(); child.stderr.destroy();        // a program it started itself can hold them open
    child.kill(over < 2000 ? 'SIGTERM' : 'SIGKILL');
  }, 250);
  return ending(() => new Promise(resolve => child.on('close', (status, signal) => { clearInterval(limit); resolve(Object.assign(run, { status, signal })); })),
    () => child.kill());
}

/**
 * The program for this source, built on first use: STATE/bin/NAME-<12 letters of the source's sha256>. A changed
 * source gets a new name, so a program older than its source never runs. tools/swift_helper.py builds the same files.
 * It is compiled under its own name in a folder beside it, so that two commands that build at once both end with a
 * whole file. macOS keeps what it prepared for a program (45 s for reading text) under that name: two different
 * programs of one name throw away each other's part, and one of two that start together fails with e5rtError 13.
 */
function swiftProgram(name, sources, { flags = [], dir = path.join(STATE_DIR(), 'bin'), spawnCompiler = spawnSync } = {}) {
  const hash = createHash('sha256');
  for (const file of sources) hash.update(fs.readFileSync(file));
  const binary = path.join(dir, `${name}-${hash.digest('hex').slice(0, 12)}`);
  if (fs.existsSync(binary)) return binary;
  fs.mkdirSync(dir, { recursive: true });
  const folder = fs.mkdtempSync(path.join(dir, 'build-')), fresh = path.join(folder, path.basename(binary));
  try {
    const built = spawnCompiler('swiftc', ['-O', ...flags, ...sources, '-o', fresh], { encoding: 'utf8', timeout: 180000 });
    if (built.error || built.status !== 0) {
      stop('SWIFT_BUILD', process.platform !== 'darwin' || built.error?.code === 'ENOENT' || /xcode-select|xcrun/.test(built.stderr || '')
        ? 'this needs macOS and its command line tools. On a Mac, run: xcode-select --install'
        : `${name} did not compile: ${(built.error?.message || built.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
    }
    fs.renameSync(fresh, binary);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  return binary;
}

export const bridgeBinary = options => swiftProgram('capcut-bridge', BRIDGE_SOURCES, { flags: ['-parse-as-library'], ...options });

/** `ocr` or `face`: the reader of tools/vision/NAME.swift. */
export const visionHelper = (name, spawnCompiler) => swiftProgram(name, [path.join(HERE, '..', 'tools', 'vision', `${name}.swift`)], { spawnCompiler });

/**
 * Is CapCut in front because the bridge brought it there? The bridge says FRONT before it does that, and BACK
 * when another app is in front again. One that was stopped or crashed never says BACK.
 */
export const tookFront = run => /^FRONT$/m.test(run.stderr) && !/^BACK$/m.test(run.stderr);

/**
 * Run the bridge. Resolves with what it printed; a failure keeps the bridge's own code
 * (EXPORT_DIALOG_MISSING, ...). `timeoutMs` only guards against a bridge that hangs: every step
 * inside it has its own limit. What `export` starts beside itself, to keep the user's app in front,
 * watches the process that called it: this one, until CapCut is closed.
 */
export async function bridge(args, { binary = bridgeBinary, timeoutMs = 300000, run } = {}) {
  const { status, signal, stdout, stderr, error } = await runAside(binary(), args, { timeoutMs, run });
  if (!error && status === 0) return stdout;
  const why = error?.message || stderr.replace(/^(FRONT|BACK)$/gm, '').trim().split('\n').pop() || `it ended with ${signal || `exit ${status}`}`;
  const [, code, text] = /^(EXPORT_[A-Z_]+): (.+)/.exec(why) || [null, 'EXPORT_BRIDGE_FAILED', `the bridge to CapCut failed: ${why}. Export again.`];
  return stop(code, text);
}

/** What this Mac allows right now, without opening CapCut: { accessibility, locked, asleep, lid, recorded, front }. */
export const bridgeCheck = async options => JSON.parse(await bridge(['check'], { timeoutMs: 20000, ...options }));

/** The app in front, asked in one go: a signal leaves no time to wait for an answer. '' = not known. */
export function frontApp() {
  try { return JSON.parse(spawnSync(bridgeBinary(), ['check'], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }).stdout).front; } catch { return ''; }
}

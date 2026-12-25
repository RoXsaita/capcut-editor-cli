/**
 * The machine-readable CLI contract.
 *
 * The skills repository documents these commands in prose, and the two drifted: the CLI
 * grew `status`, `wait-for-close`, `init-spec`, `layout screen` and the media-origin flags
 * while `capcut-cli/SKILL.md` still described the older surface, and nothing could tell.
 * A skill that names a flag the CLI does not have sends an agent into a parse error; one
 * that misses a command means the agent hand-writes draft_info.json instead.
 *
 * So the CLI owns one machine-readable answer, derived from the help text it already
 * prints rather than hand-maintained beside it. `capcutctl contract --json` emits it,
 * docs/cli-contract.json is the checked-in copy the skills validate against, and
 * test/cli-contract.test.mjs proves the derivation still matches both the help text and
 * the command dispatch in cli.mjs.
 */
import { HELP } from './cli.mjs';
import { COMMAND_DOCS, GROUPS, TRANSACTIONAL_FROM_DOCS } from './command-docs.mjs';

/**
 * The contract revision. Bump this when the *shape* of the emitted document changes —
 * a new field, a renamed key, a different nesting. Consumers pin it; the CLI version
 * moves independently every release and is not a compatibility signal on its own.
 */
export const CONTRACT_VERSION = 2;

/** Commands that dispatch on a positional subcommand (`args._[1]`). */
const SUBCOMMAND_PARENTS = new Set(['layout', 'oracle', 'mograph', 'profile', 'xray', 'stage']);

/**
 * Commands that mutate a project through the transaction machinery. These are the ones
 * `--dry-run` is a real guarantee about: each one takes it, and each one means the same
 * thing by it — resolve, validate, report, write nothing.
 *
 * Deliberately not a list of "everything that touches the disk". `snapshot` writes a
 * snapshot, `init-spec --output` writes a template, `harvest --out` writes a capture, and
 * `review` writes an output directory — none of those are transactional edits to a
 * project, and giving them a no-op `--dry-run` for symmetry would make the flag mean less,
 * not more. See test/cli-contract.test.mjs.
 */
export const TRANSACTIONAL_COMMANDS = TRANSACTIONAL_FROM_DOCS;

const OPTION = /--[a-z][a-z0-9-]*/g;

/**
 * Options that belong to the Python argparse behind `cut`, `qa`, `find` and `preview`,
 * not to the Node help text.
 *
 * The help text is a summary — it shows the flags a reader needs to get started, not the
 * complete surface. `find --strip`, `qa --ocr` and `qa --out` are real, documented in the
 * skills, and were absent from the contract because they are declared in argparse rather
 * than in HELP. A contract missing them would fail a skill for naming a flag that works.
 *
 * Declared rather than shelled out for, so building the contract stays pure and does not
 * need NumPy installed. test/cli-contract.test.mjs runs each tool's `--help` and fails if
 * this list and argparse disagree, so it cannot rot quietly.
 */
export const TOOL_OPTIONS = Object.freeze({
  cut: Object.freeze([
    '--drop', '--dry-run', '--force', '--force-running', '--fps', '--in-place', '--into', '--keep', '--lang',
    '--model', '--no-repair', '--order', '--project', '--recover-beat', '--reindex',
    '--review', '--root', '--selftest', '--trim-beat',
  ]),
  qa: Object.freeze([
    '--allow-missing', '--at-broll', '--at-cuts', '--at-scenes', '--captions', '--cut-window', '--expect',
    '--fps', '--from', '--guide', '--label', '--languages', '--max-minutes', '--native', '--no-cache', '--no-grade',
    '--ocr', '--out', '--preview', '--project', '--rects-only', '--resolution', '--selftest',
    '--sheet', '--times', '--to', '--width', '--z',
  ]),
  find: Object.freeze(['--boxes', '--context', '--focus', '--kind', '--media', '--min-score', '--moments',
    '--refresh', '--region', '--says', '--settle', '--shows', '--strip']),
});

/**
 * Read the help text into structure.
 *
 * Every command entry starts at column 2 with `capcutctl NAME`; its continuation lines are
 * indented further and carry the rest of its options and prose. Anything at column 0 ends
 * the block — those are the section headings ("Layouts are exact…", "Safety defaults:").
 */
export function parseHelp(help = HELP) {
  const lines = help.split('\n');
  const start = /^ {2}capcutctl\s+([a-z][a-z0-9-]*)(?:\s+(\S+))?/;
  const commands = new Map();
  let current = null;
  // Once an entry's continuation turns into prose (a line opening with an em dash), the flags
  // it mentions describe behaviour — "(and repairs it, as doctor --fix)", "Face pushes are
  // zoom --stress" — and are not this command's options. Reading them as options put
  // `stage --fix` and `wrap --stress` in the contract, flags neither command accepts.
  let prose = false;

  const ensure = name => {
    if (!commands.has(name)) commands.set(name, { name, options: new Set(), subcommands: new Set(), lines: [] });
    return commands.get(name);
  };

  for (const line of lines) {
    const opened = line.match(start);
    if (opened) {
      const [, name, second] = opened;
      current = ensure(name);
      prose = false;
      if (SUBCOMMAND_PARENTS.has(name) && second && !second.startsWith('--')) {
        current.subcommands.add(second);
      }
    } else if (current && (line.startsWith('  ') || line.trim() === '')) {
      // Still inside the current entry, or a blank line between wrapped lines.
      if (line.trim() === '') continue;
      if (line.trim().startsWith('—')) prose = true;
    } else if (line.length && !line.startsWith(' ')) {
      // A section heading at column 0 ends the command list for this block.
      current = null;
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (prose) continue;
    for (const option of line.match(OPTION) || []) current.options.add(option);
  }

  return commands;
}

/**
 * One command's slice of HELP, for `capcutctl <command> --help`: its usage lines, then the
 * contract's summary, example and complete option list. The whole HELP is ~37 KB, which is
 * a lot of context to spend on one command's flags.
 */
export function commandHelp(name, help = HELP) {
  const entry = parseHelp(help).get(name);
  if (!entry) return null;
  const contract = buildContract({ help }).commands[name];
  const out = [...entry.lines.map(line => line.replace(/^ {2}/, '')), ''];
  if (contract?.summary) out.push(contract.summary);
  if (contract?.example) out.push(`Example: ${contract.example}`);
  if (contract?.options?.length) out.push(`Options: ${contract.options.join(' ')}`);
  if (contract?.transactional && !contract.options.includes('--force-running')) {
    out.push('While CapCut is open: `capcutctl stage start` first. --force-running writes all the same, and CapCut can save over it.');
  }
  out.push('', 'Run `capcutctl help` for every command.');
  return `${out.join('\n')}\n`;
}

/** What `capcutctl help` prints: one line per command. The whole HELP (44 KB) is `help --all`. */
export function commandList() {
  const width = Math.max(...Object.keys(COMMAND_DOCS).map(name => name.length)) + 2;
  const out = ['capcutctl — transactional CapCut timeline control', '',
    'capcutctl NAME --help   one command: how to call it, an example, every option',
    'capcutctl help --all    everything at once, with the rules behind the commands (long)'];
  for (const [group, title] of GROUPS) {
    out.push('', title, ...Object.entries(COMMAND_DOCS).filter(([, row]) => row.group === group)
      .map(([name, row]) => `  ${name.padEnd(width)}${row.summary}`));
  }
  return `${out.join('\n')}\n`;
}

/** Build the full contract document. Pure: same help text in, same JSON out. */
export function buildContract({ help = HELP, version } = {}) {
  const parsed = parseHelp(help);
  const commands = {};
  for (const [name, entry] of [...parsed].sort(([a], [b]) => a.localeCompare(b))) {
    // `preview` is a Node command that forwards to frame_qa, so it keeps its own help-text
    // surface; cut/qa/find are pass-throughs and take argparse's.
    const fromTool = TOOL_OPTIONS[name] || [];
    const transactional = TRANSACTIONAL_COMMANDS.includes(name);
    const docs = COMMAND_DOCS[name] || {};
    commands[name] = {
      group: docs.group ?? null,
      summary: docs.summary ?? null,
      example: docs.example ?? null,
      options: [...new Set([...entry.options, ...fromTool, ...(transactional ? ['--dry-run'] : [])])].sort(),
      ...(entry.subcommands.size ? { subcommands: [...entry.subcommands].sort() } : {}),
      transactional,
    };
  }
  // `help` is dispatched but never listed as an entry in its own help text.
  if (!commands.help) {
    const docs = COMMAND_DOCS.help;
    commands.help = { group: docs.group, summary: docs.summary, example: docs.example, options: ['--all'], transactional: false };
  }
  return {
    contractVersion: CONTRACT_VERSION,
    cliVersion: version ?? null,
    // What `--dry-run` is a promise about. The skills quote this sentence; the test proves
    // every command named here accepts the flag and no other command is claimed to.
    dryRun: {
      guarantee: 'Every transactional edit command takes --dry-run.',
      commands: [...TRANSACTIONAL_COMMANDS].sort(),
    },
    commands,
  };
}

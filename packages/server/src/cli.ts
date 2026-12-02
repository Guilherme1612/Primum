import { isAbsolute } from 'node:path';
import { entriesStartingWith, entryHelp, entryName, findEntry, helpText, type Entry } from './commands.ts';
import type { Confirm } from './git-rules.ts';
import { Stop, type Call, type Caller, type Deps, type Outcome } from './outcome.ts';
import { threadAt } from './thread.ts';
import { callerOf } from './thread-token.ts';

// `threadToken` is the token a call from a Thread's terminal carries.
export type CliRequest = { argv: string[]; cwd: string; by: 'user-cli' | 'click'; threadToken?: string };
// `undo`, `confirm` and `notice` come from the Outcome, for the window's toasts and Dialog;
// the `primum` program prints only the text.
export type CliReply = { stdout: string; stderr: string; exitCode: 0 | 1 | 2; undo?: number; confirm?: Confirm; notice?: string };

export function parseCliRequest(body: unknown, threadToken: string | undefined): CliRequest | undefined {
  if (typeof body !== 'object' || body === null || !('argv' in body) || !('cwd' in body)) return undefined;
  const { argv, cwd } = body;
  const by = 'by' in body ? body.by : 'user-cli';
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === 'string')) return undefined;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
  if (by !== 'user-cli' && by !== 'click') return undefined;
  return { argv, cwd, by, ...(threadToken === undefined ? {} : { threadToken }) };
}

// Only right after the command words: anywhere later, `--help` may be the text of an argument.
const isHelp = (arg: string | undefined) => arg === '--help' || arg === '-h';

export async function runCli({ argv, cwd, by, threadToken }: CliRequest, deps: Deps): Promise<CliReply> {
  if (argv.length === 0 || (argv.length === 1 && isHelp(argv[0]))) return printed(helpText());
  const entry = findEntry(argv);
  if (!entry) return unknownCommand(argv);
  const args = argv.slice(entry.words.length);
  if (isHelp(args[0])) return printed(entryHelp(entry));

  const started = performance.now();
  const caller = callerFor({ cwd, by, ...(threadToken === undefined ? {} : { threadToken }) }, deps);
  const outcome = caller ? await invoke(entry, args, { cwd, caller }, deps) : staleToken;
  if (entry.kind === 'command') {
    deps.log.write({
      event: 'command',
      command: entry.words.join(' '),
      by: threadToken === undefined ? by : 'agent',
      ...(caller?.kind === 'thread' ? { thread: caller.threadId } : {}),
      result: outcome.result,
      ms: Math.round(performance.now() - started),
    });
  }
  return toReply(entry, outcome);
}

// A `primum` call with no token from inside a Thread worktree acts as that Thread: an Agent
// may run its shell commands where the token does not reach them. A click is the user's.
function callerFor({ cwd, by, threadToken }: Pick<CliRequest, 'cwd' | 'by' | 'threadToken'>, { store }: Deps): Caller | undefined {
  if (threadToken !== undefined || by === 'click') return callerOf(store, threadToken);
  const thread = threadAt(store, cwd);
  return thread ? { kind: 'thread', threadId: thread.id } : { kind: 'user' };
}

const staleToken: Outcome = {
  result: 'refused',
  message: 'Primum does not know the thread token of this terminal (PRIMUM_THREAD_TOKEN): its Thread is gone or runs with a new one.',
};

async function invoke(entry: Entry, args: readonly string[], call: Call, deps: Deps): Promise<Outcome> {
  if (entry.reach === 'user' && call.caller.kind === 'thread') return outOfReach(entry, call.caller);
  try {
    return await entry.invoke(args, call, deps);
  } catch (error) {
    if (error instanceof Stop) return error.outcome;
    return { result: 'failed', message: `Primum failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function outOfReach(entry: Entry, caller: Extract<Caller, { kind: 'thread' }>): Outcome {
  return {
    result: 'refused',
    message: `An Agent's reach is its own Thread, so the Agent of the Thread ${caller.threadId} cannot run \`${entryName(entry)}\`. Only the user can.`,
  };
}

function toReply(entry: Entry, outcome: Outcome): CliReply {
  switch (outcome.result) {
    case 'ok':
      return {
        ...printed(outcome.text),
        ...(outcome.undo === undefined ? {} : { undo: outcome.undo }),
        ...(outcome.notice === undefined ? {} : { notice: outcome.notice }),
      };
    case 'refused':
    case 'failed':
      return { stdout: '', stderr: line(outcome.message), exitCode: 1, ...(outcome.confirm ? { confirm: outcome.confirm } : {}) };
    case 'usage':
      return { stdout: '', stderr: line(`${outcome.message}\nUsage: ${entry.usage}`), exitCode: 2 };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function unknownCommand(argv: readonly string[]): CliReply {
  const near = entriesStartingWith(argv[0]);
  const hint = near.length > 0
    ? ['Commands that start with this word:', ...near.map((entry) => `  ${entry.usage}`)]
    : ['Run `primum help` for the list of commands.'];
  return { stdout: '', stderr: line([`Unknown command: primum ${argv.join(' ')}`, ...hint].join('\n')), exitCode: 2 };
}

function printed(text: string): CliReply {
  return { stdout: line(text), stderr: '', exitCode: 0 };
}

function line(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

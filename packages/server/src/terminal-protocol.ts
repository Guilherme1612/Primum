// What the server and the terminal host say to each other over loopback HTTP.
// The host runs each Agent in a terminal (a pseudo console) and keeps it alive when the
// server and the window stop. Every route needs the host's own token.
//
//   GET  /health                      {ok, pid, protocol}
//   GET  /terminals                   TerminalState[]
//   PUT  /terminals/<id>              TerminalSpec -> TerminalState; 409 while it runs
//   GET  /terminals/<id>              TerminalState; 404 when the host does not know it
//   GET  /terminals/<id>/stream       Server-Sent Events: `output` (a JSON string; the
//                                     first one holds the saved output), `exit`
//                                     {exitCode}, and `start` when it starts again
//   POST /terminals/<id>/input        {data}
//   POST /terminals/<id>/resize       {cols, rows}
//   POST /terminals/<id>/stop         TerminalState, once the process is gone
//   DELETE /terminals/<id>            {ok}: stops the terminal, closes its saved output
//                                     and forgets it; the file stays
//   GET  /signals                     Server-Sent Events: `signal` (a TerminalSignal) for
//                                     the last OSC 7501 report and title of each running
//                                     terminal, then one for each change and each exit
//
// The host answers the OSC 7501 probe `ESC ] 7501 ; ? ST` itself, so a program sees a
// terminal that takes its status reports.

export const protocolVersion = 1;

export const outputLineLimit = 10_000;

export type TerminalSpec = {
  file: string;
  // An array, or on Windows one command line that is already quoted.
  args: string[] | string;
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
};

export type TerminalState = { id: string; running: boolean; exitCode: number | null };

export type TerminalSize = { cols: number; rows: number };

// One OSC 7501 report (spec rev 0.4): `ESC ] 7501 ; state=<state>[:kind=<kind>] ST`.
export const oscStates = ['idle', 'working', 'done', 'blocked', 'error', 'clear'] as const;
export const oscKinds = ['permission', 'question', 'auth'] as const;
export type OscReport = { state: (typeof oscStates)[number]; kind: (typeof oscKinds)[number] | null };

export type TerminalSignal =
  | { terminal: string; source: 'osc'; report: OscReport }
  | { terminal: string; source: 'title'; title: string }
  | { terminal: string; source: 'exit'; exitCode: number | null };

export function isTerminalId(id: string): boolean {
  return /^[a-z0-9-]{1,64}$/.test(id);
}

export function terminalIdOfThread(threadId: number): string {
  return `thread-${threadId}`;
}

export function threadIdOfTerminal(id: string): number | undefined {
  const match = /^thread-([1-9][0-9]{0,15})$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

// The Thread shell: the second terminal of a Thread, with no Agent in it.
export function shellIdOfThread(threadId: number): string {
  return `shell-${threadId}`;
}

export function threadIdOfShell(id: string): number | undefined {
  const match = /^shell-([1-9][0-9]{0,15})$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

// Which terminal of a Thread: the one its Agent runs in, or its Thread shell.
export const terminalKinds = ['agent', 'shell'] as const;
export type TerminalKind = (typeof terminalKinds)[number];

// The server route the window reads one terminal of a Thread from; `/input` and `/resize`
// follow it.
export function terminalRoute(threadId: number, kind: TerminalKind): string {
  return `/threads/${threadId}/${kind === 'agent' ? 'terminal' : 'shell'}`;
}

export function terminalIdOf(kind: TerminalKind, threadId: number): string {
  return kind === 'agent' ? terminalIdOfThread(threadId) : shellIdOfThread(threadId);
}

export function parseTerminalSpec(value: unknown): TerminalSpec | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { file, args, cwd, env, cols, rows } = value as Record<string, unknown>;
  if (typeof file !== 'string' || file === '' || typeof cwd !== 'string' || cwd === '') return undefined;
  const argsOk = typeof args === 'string' || (Array.isArray(args) && args.every((arg) => typeof arg === 'string'));
  if (!argsOk) return undefined;
  if (typeof env !== 'object' || env === null || !Object.values(env).every((item) => typeof item === 'string')) return undefined;
  const size = parseTerminalSize({ cols, rows });
  if (!size) return undefined;
  return { file, args: args as string[] | string, cwd, env: env as Record<string, string>, ...size };
}

export function parseTerminalSize(value: unknown): TerminalSize | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { cols, rows } = value as Record<string, unknown>;
  const fits = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
  return fits(cols) && fits(rows) ? { cols, rows } : undefined;
}

export function parseTerminalState(value: unknown): TerminalState | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, running, exitCode } = value as Record<string, unknown>;
  if (typeof id !== 'string' || typeof running !== 'boolean') return undefined;
  if (exitCode !== null && typeof exitCode !== 'number') return undefined;
  return { id, running, exitCode };
}

export function parseTerminalSignal(value: unknown): TerminalSignal | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { terminal, source, report, title, exitCode } = value as Record<string, unknown>;
  if (typeof terminal !== 'string' || !isTerminalId(terminal)) return undefined;
  if (source === 'title') return typeof title === 'string' ? { terminal, source, title } : undefined;
  if (source === 'exit') return exitCode === null || Number.isInteger(exitCode) ? { terminal, source, exitCode: exitCode as number | null } : undefined;
  if (source !== 'osc' || typeof report !== 'object' || report === null) return undefined;
  const { state, kind } = report as Record<string, unknown>;
  const knownState = oscStates.find((known) => known === state);
  const knownKind = kind === null ? null : oscKinds.find((known) => known === kind);
  if (knownState === undefined || knownKind === undefined) return undefined;
  return { terminal, source, report: { state: knownState, kind: knownKind } };
}

export function parseTerminalInput(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { data } = value as Record<string, unknown>;
  return typeof data === 'string' && data.length <= 65_536 ? data : undefined;
}

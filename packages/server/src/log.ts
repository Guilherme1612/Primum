import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { restrictToUser } from './home.ts';

export type Result = 'ok' | 'refused' | 'failed' | 'usage';

export type By = 'user-cli' | 'click' | 'agent';

// Names and numbers only: never an argument value, terminal output, hook input or a token.
type LogEvent =
  | { event: 'server-start'; pid: number; port: number }
  | { event: 'server-stop'; pid: number }
  | { event: 'command'; command: string; by: By; thread?: number; result: Result; ms: number }
  | { event: 'hook'; agent: string; hook: string; thread: number | null; result: 'ok' | 'refused' }
  | { event: 'wait-open'; thread: number; card: number; kind: 'approval' | 'question' | 'unknown' | 'error'; subagent: boolean }
  // A hook call starts to wait for the card's answer, and ends: answered from Primum,
  // released when the Agent went on, at the hold limit, or when the hook process went away.
  | { event: 'hold-start'; thread: number; card: number }
  | { event: 'hold-end'; thread: number; card: number; how: 'answer' | 'released' | 'limit' | 'closed'; ms: number }
  | { event: 'reader-drift'; thread: number; kind: string }
  // At server start, or when the terminal host ends, a Thread that was Working or Needs me
  // lost its Agent process.
  | { event: 'thread-interrupted'; thread: number; status: 'working' | 'needs-me' }
  | { event: 'primum-install'; result: 'ok' | 'missing' | 'failed' }
  | { event: 'git'; sub: string; exit: number | null; ms: number }
  | { event: 'host-cli'; host: string; sub: string; exit: number | null; ms: number }
  | { event: 'terminal-host-start'; pid: number; port: number }
  | { event: 'terminal-host-stop'; pid: number }
  | { event: 'terminal-start'; terminal: string; pid: number }
  | { event: 'terminal-exit'; terminal: string; exitCode: number }
  | { event: 'terminal-forget'; terminal: string };

export type Log = { write(entry: LogEvent): void };

// One file per process kind per day: server-YYYY-MM-DD.jsonl, terminal-host-YYYY-MM-DD.jsonl.
export function openLog(home: string, kind: 'server' | 'terminal-host' = 'server'): Log {
  const folder = join(home, 'logs');
  mkdirSync(folder, { recursive: true });
  restrictToUser(folder);
  return {
    write(entry) {
      const t = Date.now();
      const file = join(folder, `${kind}-${new Date(t).toISOString().slice(0, 10)}.jsonl`);
      appendFileSync(file, `${JSON.stringify({ t, ...entry })}\n`, { mode: 0o600 });
    },
  };
}

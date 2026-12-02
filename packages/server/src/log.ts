import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { restrictToUser } from './home.ts';

export type Result = 'ok' | 'refused' | 'failed' | 'usage';

export type By = 'user-cli' | 'click' | 'agent';

export type LogLevel = 'info' | 'debug';

// The processes that write a log, one file each per day: `<kind>-YYYY-MM-DD.jsonl`. The
// `primum` program writes `primum-YYYY-MM-DD.jsonl` when it cannot reach the server.
export type LogKind = 'server' | 'terminal-host' | 'window';

declare const scrubbedText: unique symbol;
// Free text from outside, such as git's error line, after `scrub`. Every other text field
// of an event is a name: a Command, an Agent, a hook, a terminal id, a settings key.
export type Scrubbed = string & { readonly [scrubbedText]: true };

// Names and numbers only: never an argument value, a prompt, terminal output, hook input,
// file content, a commit message or a token.
export type LogEvent =
  | { event: 'server-start'; pid: number; port: number }
  | { event: 'server-stop'; pid: number }
  | { event: 'command'; command: string; by: By; thread?: number; result: Result; ms: number }
  // `held`: the reply waited for the user's answer, so `ms` is not the round trip of the call.
  | { event: 'hook'; agent: string; hook: string; thread: number | null; result: 'ok' | 'refused'; ms: number; held: boolean }
  | { event: 'status'; thread: number; status: 'working' | 'finished' | 'needs-me' | null }
  | { event: 'wait-open'; thread: number; card: number; kind: 'approval' | 'question' | 'unknown' | 'error'; subagent: boolean }
  // A hook call starts to wait for the card's answer, and ends: answered from Primum,
  // released when the Agent went on, at the hold limit, or when the hook process went away.
  | { event: 'hold-start'; thread: number; card: number }
  | { event: 'hold-end'; thread: number; card: number; how: 'answer' | 'released' | 'limit' | 'closed'; ms: number }
  | { event: 'reader-drift'; thread: number; kind: string }
  // `primum settings set` wrote a key (never its value), or the server read the file again.
  | { event: 'settings-set'; key: string }
  | { event: 'settings-read' }
  // settings.json does not parse (`key` null), or `key` holds a value Primum does not take:
  // the server keeps the last good value.
  | { event: 'settings-bad'; key: string | null }
  // At server start, or when the terminal host ends, a Thread that was Working or Needs me
  // lost its Agent process.
  | { event: 'thread-interrupted'; thread: number; status: 'working' | 'needs-me' }
  | { event: 'primum-install'; result: 'ok' | 'missing' | 'failed' }
  // An Agent module's step before a new Thread changed the user's Agent config, or could not.
  | { event: 'agent-config'; agent: string; result: 'changed' | 'hint' }
  // An Agent module's watch on the Agent's own server connected, lost it, or could not
  // connect (once, until it connects again).
  | { event: 'agent-watch'; agent: string; step: 'connected' | 'lost' | 'failed' }
  // A save on the Files page; never the path or the text.
  | { event: 'file-save'; thread: number; bytes: number }
  | { event: 'git'; sub: string; exit: number | null; ms: number; error?: Scrubbed }
  | { event: 'host-cli'; host: string; sub: string; exit: number | null; ms: number }
  | { event: 'terminal-host-start'; pid: number; port: number }
  | { event: 'terminal-host-stop'; pid: number }
  | { event: 'terminal-start'; terminal: string; pid: number }
  | { event: 'terminal-exit'; terminal: string; exitCode: number }
  | { event: 'terminal-forget'; terminal: string }
  // `ms`: from the window's process start to the sidebar shown; `joined`: the server ran already.
  | { event: 'window-start'; pid: number; ms: number; joined: boolean }
  | { event: 'window-stop'; pid: number }
  // A window process other than its main one ended on its own: the page, the GPU, a helper.
  | { event: 'process-gone'; process: string; reason: string; exitCode: number }
  // An error no code caught: its name and stack frames, never its message, which can hold content.
  | { event: 'uncaught'; name: string; stack: Scrubbed }
  // Memory and CPU of the process (the window: of all its processes), every 5 minutes.
  | { event: 'resources'; memoryMb: number; cpuPercent: number }
  // `version`: the release the step is about.
  | { event: 'update'; step: 'found' | 'installed' | 'rolled-back' | 'held-back' | 'failed'; version: string }
  // Debug only: one HTTP request to the server, by its path without the query.
  | { event: 'http'; method: Scrubbed; path: Scrubbed; status: number; ms: number };

const debugEvents: ReadonlySet<LogEvent['event']> = new Set(['http']);

export type Log = { write(entry: LogEvent): void };

export function logFolder(home: string): string {
  return join(home, 'logs');
}

// Where the window's crash reporter keeps its dumps. They never leave the machine on their own.
export function crashFolder(home: string): string {
  return join(logFolder(home), 'crashes');
}

export function logDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

// `level`: at `info` the log drops the debug events; the server reads it from settings.json.
export function openLog(home: string, kind: LogKind, level: () => LogLevel = () => 'info'): Log {
  const folder = logFolder(home);
  let ready = false;
  return {
    write(entry) {
      if (debugEvents.has(entry.event) && level() === 'info') return;
      // A log write never ends the process: when the folder cannot get its user-only rights
      // or the file cannot be written, this entry is lost and the next write tries again.
      try {
        // At the first write, not at open: the user-only rights take a moment on Windows, and
        // the window opens its log before its first paint.
        if (!ready) {
          mkdirSync(folder, { recursive: true });
          restrictToUser(folder);
          ready = true;
        }
        const t = Date.now();
        appendFileSync(join(folder, `${kind}-${logDay(t)}.jsonl`), `${JSON.stringify({ t, ...entry })}\n`, { mode: 0o600 });
      } catch {}
    },
  };
}

// Also without the scheme: git prints a file URL as `'//user:password@host/...'`. Up to the
// last `@`, as a password can hold one.
export function maskUrlCredentials(text: string): string {
  return text.replace(/((?:\b[a-z][a-z0-9+.-]*:)?\/\/)[^\s/'"]+@/gi, '$1');
}

const secretValue = /\b([\w.-]*(?:secret|token|passw(?:or)?d|pwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization)[\w.-]*\s*[=:]\s*["']?)(?:(?:bearer|basic)\s+)?[^\s"']+/gi;

// The second guard, for free text only: a URL loses its `user:password@`; the value after a
// name such as `token=`, `AWS_SECRET_ACCESS_KEY=` or `Authorization:` becomes `[token]`; and
// a run of 32 or more letters, digits, `_`, `+` or `-` (a token, a key) becomes `[token]`,
// except a commit hash (40 hex digits). A run with a `/` stays, as a path is one.
export function scrub(text: string, most = 300): Scrubbed {
  return maskUrlCredentials(text)
    .replace(secretValue, '$1[token]')
    .replace(/[A-Za-z0-9_+-]{32,}/g, (run) => (/^[0-9a-f]{40}$/.test(run) ? run : '[token]'))
    .slice(0, most) as Scrubbed;
}

const sampleMs = 5 * 60_000;

// How often a process samples its memory and CPU, and the server prunes the logs.
// PRIMUM_TEST_SAMPLE_MS sets it in tests.
export function sampleEveryMs(): number {
  const test = Number(process.env['PRIMUM_TEST_SAMPLE_MS']);
  return process.env['PRIMUM_TEST_MODULES'] === '1' && Number.isInteger(test) && test > 0 ? test : sampleMs;
}

export type Sample = () => { memoryMb: number; cpuPercent: number };

// This process alone: its resident memory, and its CPU time since the last sample.
function processSample(): Sample {
  let cpu = process.cpuUsage();
  let at = performance.now();
  return () => {
    const nextCpu = process.cpuUsage();
    const nextAt = performance.now();
    const usedMs = (nextCpu.user - cpu.user + nextCpu.system - cpu.system) / 1000;
    const cpuPercent = nextAt > at ? (100 * usedMs) / (nextAt - at) : 0;
    cpu = nextCpu;
    at = nextAt;
    return { memoryMb: Math.round(process.memoryUsage.rss() / 1024 / 1024), cpuPercent: Math.round(cpuPercent * 10) / 10 };
  };
}

// Logs the process's memory and CPU every 5 minutes, and an error no code caught, which
// still ends the process as before.
export function logProcess(log: Log, sample: Sample = processSample()): void {
  setInterval(() => log.write({ event: 'resources', ...sample() }), sampleEveryMs()).unref();
  process.on('uncaughtExceptionMonitor', (error) => {
    const name = error instanceof Error ? error.name : typeof error;
    const frames = error instanceof Error ? (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)) : [];
    try {
      log.write({ event: 'uncaught', name: scrub(name, 80), stack: scrub(frames.map((line) => line.trim()).join('\n'), 4000) });
    } catch {}
  });
}

import { spawn } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { parseJson, serverSentEvents, sseEvent, startEventStream } from './http-kit.ts';
import { outsideInstall, programs } from './programs.ts';
import { answersHealth, readRunFileOrUnreadable, renamePauseMs, renameTries, type RunFile } from './run-file.ts';
import {
  parseTerminalSignal, parseTerminalState, type TerminalSignal, type TerminalSize, type TerminalSpec, type TerminalState,
} from './terminal-protocol.ts';

export type TerminalHost = {
  start(id: string, spec: TerminalSpec): Promise<TerminalState | 'running'>;
  // The reads and the stop do not start a host: with no host, nothing runs.
  list(): Promise<TerminalState[]>;
  state(id: string): Promise<TerminalState | undefined>;
  stop(id: string): Promise<TerminalState | undefined>;
  // Stops the terminal and lets the host close its saved output, which stays on disk.
  forget(id: string): Promise<void>;
  // The HTTP status of the host's answer; 409 when nothing runs.
  input(id: string, data: string): Promise<number>;
  resize(id: string, size: TerminalSize): Promise<number>;
  relay(id: string, response: ServerResponse): Promise<void>;
  // Gives the listener the signals of the running host, and of each host that starts later.
  // `lost` runs when a host that it followed ends: its terminals end with it.
  followSignals(listener: (signal: TerminalSignal) => void, lost: () => void): void;
  // The protocol version of the running host; undefined when none runs, null when it does not say.
  protocol(): Promise<number | null | undefined>;
  // Ends the running host, for an update that changes its protocol.
  quit(): Promise<void>;
};

const runFileName = 'terminal-host.json';
const startWaitMs = 10_000;
const callTimeoutMs = 10_000;
const slowClientBytes = 16 * 1024 * 1024;

export function linkTerminalHost(home: string): TerminalHost {
  let known: RunFile | undefined;
  let starting: Promise<RunFile> | undefined;
  let signalListener: ((signal: TerminalSignal) => void) | undefined;
  let onLost: (() => void) | undefined;
  let followed: string | undefined;

  // A host that was killed leaves its run file behind. Another process can hold the run file
  // for a moment while it reads it; the reads wait for it as long as a write does.
  async function running(): Promise<RunFile | undefined> {
    let run = readRunFileOrUnreadable(home, runFileName);
    for (let tries = 1; run === 'unreadable' && tries < renameTries; tries++) {
      await new Promise((resolve) => setTimeout(resolve, renamePauseMs));
      run = readRunFileOrUnreadable(home, runFileName);
    }
    if (typeof run !== 'object' || !alive(run.pid)) return undefined;
    if (run.token !== known?.token) {
      if (!(await answersHealth(run))) return undefined;
      known = run;
    }
    follow(run);
    return run;
  }

  function follow(run: RunFile): void {
    const listener = signalListener;
    if (!listener || followed === run.token) return;
    followed = run.token;
    void (async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${run.port}/signals`, { headers: { authorization: `Bearer ${run.token}` } });
        if (response.status !== 200 || !response.body) return;
        for await (const event of serverSentEvents(response.body)) {
          const signal = event.name === 'signal' ? parseTerminalSignal(parseJson(event.data)) : undefined;
          if (signal) listener(signal);
        }
      } catch {
      } finally {
        if (followed === run.token) followed = undefined;
        if (await ended(run.pid)) onLost?.();
      }
    })();
  }

  function ensure(): Promise<RunFile> {
    starting ??= (async () => {
      const found = await running();
      if (found) return found;
      const { program, entry } = await outsideInstall(home, programs.terminalHost);
      const child = spawn(program, [entry], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      });
      child.unref();
      const deadline = Date.now() + startWaitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const started = await running();
        if (started) return started;
      }
      throw new Error('The terminal host did not start in 10 s.');
    })().finally(() => (starting = undefined));
    return starting;
  }

  async function call(run: RunFile, method: string, path: string, body?: unknown): Promise<{ status: number; value: unknown }> {
    try {
      const response = await fetch(`http://127.0.0.1:${run.port}${path}`, {
        method,
        headers: { authorization: `Bearer ${run.token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(callTimeoutMs),
      });
      return { status: response.status, value: await response.json() };
    } catch (error) {
      known = undefined;
      throw error;
    }
  }

  const path = (id: string, action = '') => `/terminals/${encodeURIComponent(id)}${action}`;

  return {
    async start(id, spec) {
      const answer = await call(await ensure(), 'PUT', path(id), spec).catch(async () => call(await ensure(), 'PUT', path(id), spec));
      if (answer.status === 409) return 'running';
      const state = answer.status === 200 ? parseTerminalState(answer.value) : undefined;
      if (!state) throw new Error(`The terminal host could not start the terminal: ${errorText(answer.value)}`);
      return state;
    },
    async list() {
      const run = await running();
      if (!run) return [];
      const answer = await call(run, 'GET', '/terminals');
      if (!Array.isArray(answer.value)) return [];
      return answer.value.map(parseTerminalState).filter((state) => state !== undefined);
    },
    async state(id) {
      const run = await running();
      if (!run) return undefined;
      const answer = await call(run, 'GET', path(id));
      return answer.status === 200 ? parseTerminalState(answer.value) : undefined;
    },
    async stop(id) {
      const run = await running();
      if (!run) return undefined;
      const answer = await call(run, 'POST', path(id, '/stop'));
      return answer.status === 200 ? parseTerminalState(answer.value) : undefined;
    },
    async forget(id) {
      const run = await running();
      if (run) await call(run, 'DELETE', path(id));
    },
    async input(id, data) {
      const run = await running();
      return run ? (await call(run, 'POST', path(id, '/input'), { data })).status : 409;
    },
    async resize(id, size) {
      const run = await running();
      return run ? (await call(run, 'POST', path(id, '/resize'), size)).status : 409;
    },
    async relay(id, response) {
      const run = await ensure();
      const abort = new AbortController();
      response.on('close', () => abort.abort());
      const upstream = await fetch(`http://127.0.0.1:${run.port}${path(id, '/stream')}`, {
        headers: { authorization: `Bearer ${run.token}` },
        signal: abort.signal,
      });
      startEventStream(response);
      if (upstream.status !== 200 || !upstream.body) {
        response.end(sseEvent('output', '""') + sseEvent('exit', JSON.stringify({ exitCode: null })));
        return;
      }
      try {
        for await (const chunk of upstream.body) {
          response.write(chunk);
          if (response.writableLength > slowClientBytes) response.destroy();
        }
      } catch {
      }
      response.end();
    },
    followSignals(listener, lost) {
      signalListener = listener;
      onLost = lost;
      void running();
    },
    async protocol() {
      const run = await running();
      if (!run) return undefined;
      const { value } = await call(run, 'GET', '/health');
      return typeof value === 'object' && value !== null && 'protocol' in value && typeof value.protocol === 'number' ? value.protocol : null;
    },
    async quit() {
      const run = await running();
      if (!run) return;
      try {
        process.kill(run.pid);
      } catch {
        return;
      }
      await ended(run.pid);
    },
  };
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

// The signal stream of a host that ends closes a moment before its process is gone.
async function ended(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 20; tries++) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function errorText(value: unknown): string {
  if (typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string') return value.error;
  return 'no reason given';
}

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { primumHome, windowsTool } from '@primum/server/home';
import { parseConfirm } from '@primum/server/git-rules';
import { isProjectIcon } from '@primum/server/project-icon';
import { readRunFile, type RunFile } from '@primum/server/run-file';
import type { Snapshot, SnapshotAgent, SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import type { CliReply, TerminalEvent } from './api.ts';

const startTimeoutMs = 20_000;
const retryMs = 500;
const notRunning: CliReply = { stdout: '', stderr: 'Primum is not running. Close the window and open Primum again.', exitCode: 3 };

export type ServerLink = {
  run(argv: string[]): Promise<CliReply>;
  // Follows a terminal stream, such as `/threads/3/terminal`, until the signal aborts, and
  // connects again when the stream breaks; each connection starts with `reset`, then the
  // saved output.
  followTerminal(path: string, onEvent: (event: TerminalEvent) => void, signal: AbortSignal): void;
  // Sends keys or a size to a Thread's terminal, in the order of the calls; a lost one is
  // not sent again.
  post(path: string, body: unknown): void;
  // A read from the server: its status and JSON body, or undefined when it does not answer.
  get(path: string): Promise<{ status: number; body: unknown } | undefined>;
  // A write that is not a Command, such as a file save: the same answer as `get`.
  submit(path: string, body: unknown): Promise<{ status: number; body: unknown } | undefined>;
  // True once this window started the server, because none answered.
  startedServer(): boolean;
};

// `program`: the server's entry file, and what it adds to the environment it gets.
export function followServer(program: { main: string; env: NodeJS.ProcessEnv }, onSnapshot: (snapshot: Snapshot) => void): ServerLink {
  const home = primumHome();

  async function answering(): Promise<RunFile | undefined> {
    const run = readRunFile(home);
    if (!run) return undefined;
    try {
      const response = await fetch(url(run, '/health'), { headers: auth(run), signal: AbortSignal.timeout(1000) });
      return response.ok ? run : undefined;
    } catch {
      return undefined;
    }
  }

  let starting: Promise<RunFile> | undefined;
  let spawned = false;

  function joinOrStart(): Promise<RunFile> {
    starting ??= (async () => {
      const running = await answering();
      if (running) return running;
      spawned = true;
      startServer(program);
      const deadline = Date.now() + startTimeoutMs;
      while (Date.now() < deadline) {
        await sleep(150);
        const started = await answering();
        if (started) return started;
      }
      throw new Error('The Primum server did not start.');
    })().finally(() => (starting = undefined));
    return starting;
  }

  async function follow(): Promise<never> {
    for (;;) {
      try {
        const run = await joinOrStart();
        const response = await fetch(url(run, '/events'), { headers: auth(run) });
        if (response.ok && response.body) {
          for await (const { data } of events(response.body)) {
            const snapshot = parseSnapshot(data);
            if (snapshot) onSnapshot(snapshot);
          }
        }
      } catch {}
      await sleep(retryMs);
    }
  }

  async function followTerminal(path: string, onEvent: (event: TerminalEvent) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const run = await joinOrStart();
        const response = await fetch(url(run, path), { headers: auth(run), signal });
        if (response.ok && response.body) {
          onEvent({ kind: 'reset' });
          for await (const { event, data } of events(response.body)) {
            const terminalEvent = parseTerminalEvent(event, data);
            if (terminalEvent) onEvent(terminalEvent);
          }
        }
      } catch {}
      if (!signal.aborted) await sleep(retryMs);
    }
  }

  // A GET, or a POST of `body`: the status and JSON body, or undefined when the server does not answer.
  async function ask(path: string, body?: unknown): Promise<{ status: number; body: unknown } | undefined> {
    const run = readRunFile(home);
    if (!run) return undefined;
    try {
      const response = await fetch(
        url(run, path),
        body === undefined
          ? { headers: auth(run) }
          : { method: 'POST', headers: { ...auth(run), 'content-type': 'application/json' }, body: JSON.stringify(body) },
      );
      return { status: response.status, body: parseJson(await response.text()) };
    } catch {
      return undefined;
    }
  }

  // Two posts on their way at once can reach the terminal in either order, and a typed
  // `work` then reaches the Agent as `wor\rk`. So a post goes once the one before it is answered.
  let posting: Promise<unknown> = Promise.resolve();

  void follow();

  return {
    followTerminal(path, onEvent, signal) {
      void followTerminal(path, onEvent, signal);
    },
    post(path, body) {
      posting = posting.then(() => ask(path, body));
    },
    get: (path) => ask(path),
    submit: (path, body) => ask(path, body),
    startedServer: () => spawned,
    async run(argv) {
      const run = readRunFile(home);
      if (!run) return notRunning;
      try {
        const response = await fetch(url(run, '/cli'), {
          method: 'POST',
          headers: { ...auth(run), 'content-type': 'application/json' },
          body: JSON.stringify({ argv, cwd: homedir(), by: 'click' }),
        });
        if (!response.ok) return { stdout: '', stderr: `The Primum server answered ${response.status}.`, exitCode: 1 };
        return parseReply(await response.json()) ?? { stdout: '', stderr: 'The Primum server sent a reply this window cannot read.', exitCode: 1 };
      } catch {
        return notRunning;
      }
    },
  };
}

function url(run: RunFile, path: string): string {
  return `http://127.0.0.1:${run.port}${path}`;
}

function auth(run: RunFile): Record<string, string> {
  return { authorization: `Bearer ${run.token}` };
}

// On Windows, Node gives a child every inheritable handle of this process, and Chromium holds
// the pipe of a GPU or page process inheritable while it starts one. A server started in that
// moment keeps the pipe open after the GPU process is gone, and then the window hangs when it
// quits, because it waits for the GPU process forever. So on Windows the shell starts the
// server: PowerShell's Start-Process gives a child none of the parent's handles.
// ELECTRON_RUN_AS_NODE makes Electron's own binary run the server as plain Node.
function startServer(program: { main: string; env: NodeJS.ProcessEnv }): void {
  const env = { ...process.env, ...program.env, ELECTRON_RUN_AS_NODE: '1' };
  const child =
    process.platform === 'win32'
      ? spawn(windowsTool(join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-Command', startOnWindows], {
          env: { ...env, PRIMUM_SERVER_EXE: process.execPath, PRIMUM_SERVER_MAIN: program.main },
          stdio: 'ignore',
          windowsHide: true,
        })
      : spawn(process.execPath, [program.main], { env, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

// The paths come in the environment, so no quoting of them reaches the script.
const startOnWindows = [
  '$exe = $env:PRIMUM_SERVER_EXE; $main = $env:PRIMUM_SERVER_MAIN',
  'Remove-Item Env:PRIMUM_SERVER_EXE, Env:PRIMUM_SERVER_MAIN',
  `Start-Process -FilePath $exe -ArgumentList ('"' + $main + '"') -WindowStyle Hidden`,
].join('; ');

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const block = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const data = block.filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
      const event = block.find((line) => line.startsWith('event: '))?.slice(7) ?? 'message';
      if (data.length > 0) yield { event, data: data.join('\n') };
    }
  }
}

function parseTerminalEvent(event: string, data: string): TerminalEvent | undefined {
  const value = parseJson(data);
  if (event === 'output' && typeof value === 'string') return { kind: 'output', data: value };
  if (event === 'start') return { kind: 'start' };
  if (event === 'exit' && typeof value === 'object' && value !== null && 'exitCode' in value) {
    const { exitCode } = value;
    if (exitCode === null || typeof exitCode === 'number') return { kind: 'exit', exitCode };
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseSnapshot(data: string): Snapshot | undefined {
  const value = parseJson(data);
  if (typeof value !== 'object' || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  const projects = parseAll(fields['projects'], parseProject);
  const threads = parseAll(fields['threads'], parseThread);
  const agents = parseAll(fields['agents'], parseAgent);
  const waits = parseAll(fields['waits'], parseWait);
  const promptBox = fields['promptBox'];
  if (promptBox !== 'dock' && promptBox !== 'line') return undefined;
  const update = fields['update'] === null ? null : parseUpdate(fields['update']);
  const firstLaunch = fields['firstLaunch'];
  if (typeof firstLaunch !== 'boolean') return undefined;
  return projects && threads && agents && waits && update !== undefined ? { projects, threads, agents, promptBox, waits, update, firstLaunch } : undefined;
}

type UpdateOffer = NonNullable<Snapshot['update']>;

const updateSteps = ['ready', 'downloading', 'held', 'installing'] as const satisfies readonly UpdateOffer['step'][];

function parseUpdate(value: unknown): UpdateOffer | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { version, stopsAgents, step, problem } = value as Record<string, unknown>;
  if (!isText(version) || typeof stopsAgents !== 'boolean' || (problem !== null && !isText(problem))) return undefined;
  const known = updateSteps.find((one) => one === step);
  return known && { version, stopsAgents, step: known, problem };
}

type Wait = Snapshot['waits'][number];
type Question = Extract<Wait['card'], { kind: 'question' }>['questions'][number];

function parseWait(value: unknown): Wait | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, threadId, card, subagent, held } = value as Record<string, unknown>;
  if (typeof id !== 'number' || typeof threadId !== 'number' || !isTextOrNull(subagent) || typeof held !== 'boolean') return undefined;
  const parsed = parseCard(card);
  return parsed && { id, threadId, card: parsed, subagent, held };
}

function parseCard(value: unknown): Wait['card'] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  switch (fields['kind']) {
    case 'approval': {
      const { tool, detail } = fields;
      return isText(tool) && isText(detail) ? { kind: 'approval', tool, detail } : undefined;
    }
    case 'question': {
      const questions = parseAll(fields['questions'], parseQuestion);
      return questions && { kind: 'question', questions };
    }
    case 'unknown':
      return { kind: 'unknown' };
    case 'error': {
      const { reason, text, exited, restart } = fields;
      if (!isText(reason) || !isText(text) || typeof exited !== 'boolean' || typeof restart !== 'boolean') return undefined;
      return { kind: 'error', reason, text, exited, restart };
    }
    default:
      return undefined;
  }
}

function parseQuestion(value: unknown): Question | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { header, question, multiSelect, options } = value as Record<string, unknown>;
  if (!isText(header) || !isText(question) || typeof multiSelect !== 'boolean') return undefined;
  const parsed = parseAll(options, (option) => {
    if (typeof option !== 'object' || option === null) return undefined;
    const { label, description } = option as Record<string, unknown>;
    return isText(label) && isText(description) ? { label, description } : undefined;
  });
  return parsed && { header, question, multiSelect, options: parsed };
}

function parseAll<T>(value: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(parse);
  return items.every((item) => item !== undefined) ? items : undefined;
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseProject(value: unknown): SnapshotProject | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward } = value as Record<string, unknown>;
  if (typeof id !== 'number' || !isText(name) || !isText(path) || !isText(remote) || typeof pinned !== 'boolean') return undefined;
  if (!isText(icon) || !isProjectIcon(icon)) return undefined;
  if (!isTextOrNull(defaultBranch) || !isTextOrNull(setupCommand) || typeof setupConfirmed !== 'boolean') return undefined;
  if (typeof askOutward !== 'boolean') return undefined;
  return { id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward };
}

function parseThread(value: unknown): SnapshotThread | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  const { id, projectId, agent, title, branch, baseBranch, state, status, pinned, shell, hooks, readerDrift, chatVersion, createdAt, archivedAt } = fields;
  if (typeof id !== 'number' || typeof projectId !== 'number') return undefined;
  if (!isText(agent) || !isText(title) || !isText(branch) || !isText(baseBranch)) return undefined;
  if (state !== 'running' && state !== 'stopped' && state !== 'archived') return undefined;
  if (status !== null && status !== 'working' && status !== 'finished' && status !== 'needs-me') return undefined;
  if (!isTextOrNull(readerDrift) || typeof chatVersion !== 'number' || !isText(createdAt) || !isTextOrNull(archivedAt)) return undefined;
  if (typeof pinned !== 'boolean' || typeof shell !== 'boolean' || typeof hooks !== 'boolean') return undefined;
  return { id, projectId, agent, title, branch, baseBranch, state, status, pinned, shell, hooks, readerDrift, chatVersion, createdAt, archivedAt };
}

function parseAgent(value: unknown): SnapshotAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, displayName, chat, hookHint, tooOld } = value as Record<string, unknown>;
  return isText(id) && isText(displayName) && typeof chat === 'boolean' && isTextOrNull(hookHint) && isTextOrNull(tooOld)
    ? { id, displayName, chat, hookHint, tooOld }
    : undefined;
}

function parseReply(value: unknown): CliReply | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { stdout, stderr, exitCode, undo, confirm, notice } = value as Record<string, unknown>;
  if (typeof stdout !== 'string' || typeof stderr !== 'string' || typeof exitCode !== 'number') return undefined;
  if (notice !== undefined && typeof notice !== 'string') return undefined;
  const parsedConfirm = confirm === undefined ? undefined : parseConfirm(confirm);
  if ((undo !== undefined && !Number.isSafeInteger(undo)) || (confirm !== undefined && !parsedConfirm)) return undefined;
  return {
    stdout,
    stderr,
    exitCode,
    ...(typeof undo === 'number' ? { undo } : {}),
    ...(parsedConfirm ? { confirm: parsedConfirm } : {}),
    ...(notice === undefined ? {} : { notice }),
  };
}

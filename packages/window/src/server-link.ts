import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { primumHome } from '@primum/server/home';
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
  // Follows a Thread's terminal until the signal aborts, and connects again when the
  // stream breaks; each connection starts with `reset`, then the saved output.
  followTerminal(threadId: number, onEvent: (event: TerminalEvent) => void, signal: AbortSignal): void;
  // Sends keys or a size to a Thread's terminal; a lost one is not sent again.
  post(path: string, body: unknown): void;
  // A read from the server: its status and JSON body, or undefined when it does not answer.
  get(path: string): Promise<{ status: number; body: unknown } | undefined>;
};

export function followServer(serverMain: string, onSnapshot: (snapshot: Snapshot) => void): ServerLink {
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

  function joinOrStart(): Promise<RunFile> {
    starting ??= (async () => {
      const running = await answering();
      if (running) return running;
      // ELECTRON_RUN_AS_NODE makes Electron's own binary run the server as plain Node.
      const child = spawn(process.execPath, [serverMain], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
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

  async function followTerminal(threadId: number, onEvent: (event: TerminalEvent) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const run = await joinOrStart();
        const response = await fetch(url(run, `/threads/${threadId}/terminal`), { headers: auth(run), signal });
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

  void follow();

  return {
    followTerminal(threadId, onEvent, signal) {
      void followTerminal(threadId, onEvent, signal);
    },
    post(path, body) {
      const run = readRunFile(home);
      if (!run) return;
      fetch(url(run, path), {
        method: 'POST',
        headers: { ...auth(run), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => {});
    },
    async get(path) {
      const run = readRunFile(home);
      if (!run) return undefined;
      try {
        const response = await fetch(url(run, path), { headers: auth(run) });
        return { status: response.status, body: parseJson(await response.text()) };
      } catch {
        return undefined;
      }
    },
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
  return projects && threads && agents && waits ? { projects, threads, agents, promptBox, waits } : undefined;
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
  const { id, projectId, agent, title, branch, baseBranch, state, status, readerDrift, chatVersion, createdAt, archivedAt } = value as Record<string, unknown>;
  if (typeof id !== 'number' || typeof projectId !== 'number') return undefined;
  if (!isText(agent) || !isText(title) || !isText(branch) || !isText(baseBranch)) return undefined;
  if (state !== 'running' && state !== 'stopped' && state !== 'archived') return undefined;
  if (status !== null && status !== 'working' && status !== 'finished' && status !== 'needs-me') return undefined;
  if (!isTextOrNull(readerDrift) || typeof chatVersion !== 'number' || !isText(createdAt) || !isTextOrNull(archivedAt)) return undefined;
  return { id, projectId, agent, title, branch, baseBranch, state, status, readerDrift, chatVersion, createdAt, archivedAt };
}

function parseAgent(value: unknown): SnapshotAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, displayName, chat } = value as Record<string, unknown>;
  return isText(id) && isText(displayName) && typeof chat === 'boolean' ? { id, displayName, chat } : undefined;
}

function parseReply(value: unknown): CliReply | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { stdout, stderr, exitCode, undo, confirm } = value as Record<string, unknown>;
  if (typeof stdout !== 'string' || typeof stderr !== 'string' || typeof exitCode !== 'number') return undefined;
  const parsedConfirm = confirm === undefined ? undefined : parseConfirm(confirm);
  if ((undo !== undefined && !Number.isSafeInteger(undo)) || (confirm !== undefined && !parsedConfirm)) return undefined;
  return {
    stdout,
    stderr,
    exitCode,
    ...(typeof undo === 'number' ? { undo } : {}),
    ...(parsedConfirm ? { confirm: parsedConfirm } : {}),
  };
}

import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openOutputFile } from '../../terminal-host/src/output-file.ts';
import { agentModules } from '../src/modules/index.ts';
import { holdLimitMs, restartReason } from '../src/thread-status.ts';
import { makeSandbox, stopProcess, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

const root = join(import.meta.dirname, '..', '..', '..');
const serverMain = join(root, 'packages', 'server', 'src', 'main.ts');
const hostMain = join(root, 'packages', 'terminal-host', 'src', 'main.ts');

type RunFile = { port: number; token: string; pid: number };
const runFile = (name: string) => JSON.parse(readFileSync(join(sandbox.home, name), 'utf8')) as RunFile;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function threads(...titles: string[]): Promise<ChildProcess> {
  const server = await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  for (const [index, title] of titles.entries()) {
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title])).exitCode).toBe(0);
    await sandbox.waitForOutput(index + 1, 'tick 1');
  }
  return server;
}

async function killAndWait(pid: number): Promise<void> {
  process.kill(pid);
  for (let tries = 0; tries < 100; tries++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await wait(50);
  }
  throw new Error(`The process ${pid} did not end.`);
}

// Starts two copies of a program on the sandbox home at the same moment, and gives back
// the one that still runs once the other exits, with what the other printed.
async function startTwice(main: string, ready: string): Promise<{ running: ChildProcess[]; refused: string[] }> {
  const children = [0, 1].map(() => spawn(process.execPath, [main], { env: sandbox.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
  const outputs = children.map((child) => {
    const output = { text: '' };
    child.stdout?.on('data', (chunk: Buffer) => (output.text += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (output.text += chunk.toString('utf8')));
    return output;
  });
  try {
    const deadline = Date.now() + 15_000;
    const exited = () => children.filter((child) => child.exitCode !== null);
    while (Date.now() < deadline && (exited().length === 0 || !outputs.some(({ text }) => text.includes(ready)))) await wait(100);
    const running = children.filter((child) => child.exitCode === null);
    return { running, refused: children.flatMap((child, index) => (child.exitCode === null ? [] : [`${child.exitCode}: ${outputs[index]!.text}`])) };
  } finally {
    for (const child of children) await stopProcess(child);
  }
}

describe('one server and one terminal host per home', () => {
  test('two servers started at once on a new home: one runs, the other says Primum is already running', async () => {
    const { running, refused } = await startTwice(serverMain, 'Primum server is running');
    expect(running).toHaveLength(1);
    expect(refused).toEqual([expect.stringMatching(/^1: Primum is already running/)]);
    expect(runFile('run.json').pid).toBe(running[0]?.pid);
  });

  test('two servers started at once on a home that ran before: one runs, the other says Primum is already running', async () => {
    await stopProcess(await sandbox.startServer());
    const { running, refused } = await startTwice(serverMain, 'Primum server is running');
    expect(running).toHaveLength(1);
    expect(refused).toEqual([expect.stringMatching(/^1: Primum is already running/)]);
  });

  test('two terminal hosts started at once: one runs and its run file names it, the other says it is already running', async () => {
    const children = [0, 1].map(() => spawn(process.execPath, [hostMain], { env: sandbox.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
    let refused = '';
    for (const child of children) child.stderr?.on('data', (chunk: Buffer) => (refused += chunk.toString('utf8')));
    try {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !children.some((child) => child.exitCode !== null)) await wait(100);
      await wait(1_000);
      const running = children.filter((child) => child.exitCode === null);
      expect(running).toHaveLength(1);
      expect(refused).toMatch(/^The terminal host is already running/);
      expect(runFile('terminal-host.json').pid).toBe(running[0]?.pid);
    } finally {
      for (const child of children) await stopProcess(child);
    }
  });
});

describe('a terminal host that dies', () => {
  test('counts as nothing runs: stop, archive and list work on the first try', async () => {
    await threads('One', 'Two');
    await killAndWait(runFile('terminal-host.json').pid);

    expect(await sandbox.primum(['thread', 'stop', '1'])).toMatchObject({ stderr: '', exitCode: 0 });
    expect(await sandbox.primum(['thread', 'archive', '2'])).toMatchObject({ stderr: '', exitCode: 0 });
    const listed = await sandbox.primum(['thread', 'list']);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toMatch(/^1 +app +fake +stopped /m);
    expect(listed.stdout).toMatch(/^2 +app +fake +archived /m);
  });

  test('while a Thread works ends its turn with the Stop on error card that a restart gives', async () => {
    await threads('One');
    await sandbox.type(1, 'work\r');
    await sandbox.waitForStatus(1, 'working');

    await killAndWait(runFile('terminal-host.json').pid);

    await sandbox.waitForStatus(1, 'needs-me');
    const { waits } = await sandbox.snapshot();
    expect(waits.map(({ threadId, card }) => ({ threadId, card }))).toEqual([
      { threadId: 1, card: { kind: 'error', reason: restartReason, text: '', exited: true, restart: true } },
    ]);
  });
});

// Keeps every other process from reading the file until the returned function runs, as
// another program on the machine can for a moment.
async function holdUnreadable(file: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    chmodSync(file, 0);
    return async () => chmodSync(file, 0o600);
  }
  const hold = "$file = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'None'); 'held'; [Console]::In.ReadLine() | Out-Null";
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hold], {
    env: { ...process.env, HELD_FILE: file },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    holder.stdout.once('data', resolve);
    holder.once('exit', (code) => reject(new Error(`The holder exited with ${code}.`)));
  });
  return () => stopProcess(holder);
}

// What `primum` gets for `argv`, sent straight to the server, so the server reads at once.
async function cli(argv: string[]): Promise<{ stdout: string; exitCode: number }> {
  const { port, token } = runFile('run.json');
  const response = await fetch(`http://127.0.0.1:${port}/cli`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ argv, cwd: sandbox.repos }),
  });
  return (await response.json()) as { stdout: string; exitCode: number };
}

describe('a terminal host whose run file another program holds for a moment', () => {
  test('still lists its running Agent as running, and nothing is marked stopped', async () => {
    await threads('One');
    const release = await holdUnreadable(join(sandbox.home, 'terminal-host.json'));
    const listed = cli(['thread', 'list']);
    await wait(150);
    await release();
    expect(await listed).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^1 +app +fake +running /m) });
    expect((await sandbox.snapshot()).threads.map(({ id, state }) => ({ id, state }))).toEqual([{ id: 1, state: 'running' }]);
  });
});

describe('a server restart', () => {
  test('keeps the needs-me status a hook set, over an older OSC report', async () => {
    const server = await threads('One');
    await sandbox.type(1, 'osc working\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForStatus(1, 'needs-me');

    await stopProcess(server);
    await sandbox.startServer();
    await wait(2_000);

    expect(await sandbox.status(1)).toBe('needs-me');
  });

  test('keeps the finished status a hook set, over an older OSC report', async () => {
    const server = await threads('One');
    await sandbox.type(1, 'osc working\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'finish\r');
    await sandbox.waitForStatus(1, 'finished');

    await stopProcess(server);
    await sandbox.startServer();
    await wait(2_000);

    expect(await sandbox.status(1)).toBe('finished');
  });

  test('no longer knows what the Agent asks: thread send and thread answer type nothing and name the Terminal view', async () => {
    const server = await sandbox.startServer();
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', 'One'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'tick 1');
    await sandbox.type(1, 'question\r');
    await sandbox.waitForStatus(1, 'needs-me');

    await stopProcess(server);
    await sandbox.startServer();
    await wait(2_000);

    expect(await sandbox.status(1)).toBe('needs-me');
    const inTerminal = { stdout: '', stderr: 'The Agent of the Thread 1 asks in its terminal now. Answer in the Terminal view.\n', exitCode: 1 };
    expect(await sandbox.primum(['thread', 'send', '1', 'use green'])).toEqual(inTerminal);
    expect(await sandbox.primum(['thread', 'answer', '1', 'deny', '--message', 'use green'])).toEqual(inTerminal);
    const typed = sandbox.terminalOutput(1);
    expect(typed).not.toContain('no, instead: ');
    expect(typed).not.toContain('use green');
  });
});

describe('the saved output', () => {
  test('stays bounded in bytes when the output has no line break', () => {
    const folder = mkdtempSync(join(tmpdir(), 'primum output-'));
    try {
      const path = join(folder, 'thread-1.log');
      const output = openOutputFile(path);
      const redraw = `${'x'.repeat(79)}\r`.repeat(1_000);
      for (let index = 0; index < 200; index++) output.write(redraw);
      output.write('the last words');
      expect(statSync(path).size).toBeLessThanOrEqual(5 * 1024 * 1024);
      expect(output.read().endsWith(`${'x'.repeat(79)}\rthe last words`)).toBe(true);
      output.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('the primum command', () => {
  test('shows help only for a first --help or -h, so a later one is a plain argument', async () => {
    await threads('One');

    expect(await sandbox.primum(['thread', 'send', '1', '-h'])).toEqual({ stdout: 'Sent the text to the Agent of the Thread 1.\n', stderr: '', exitCode: 0 });
    await sandbox.waitForOutput(1, 'fake agent got "-h"');
    expect((await sandbox.primum(['thread', 'send', '1', '--help'])).stdout).toBe('Sent the text to the Agent of the Thread 1.\n');
    await sandbox.waitForOutput(1, 'fake agent got "--help"');

    const help = await sandbox.primum(['thread', 'send', '--help']);
    expect(help.stdout).toMatch(/^Usage: primum thread send /);
    expect(help.exitCode).toBe(0);
  });

  test('primum --help and primum -h print the list of commands', async () => {
    await sandbox.startServer();
    const list = await sandbox.primum(['help']);
    expect(await sandbox.primum(['--help'])).toEqual(list);
    expect(await sandbox.primum(['-h'])).toEqual(list);
    expect(list).toMatchObject({ stderr: '', exitCode: 0 });
  });
});

describe('Project names', () => {
  test('a folder whose name starts with - gets a name without it, which every Command takes', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('-dash');

    const added = await sandbox.primum(['project', 'add', clone]);
    expect(added.stdout).toMatch(/^Added the Project dash\./);
    expect(await sandbox.primum(['project', 'pin', 'dash'])).toMatchObject({ stdout: 'Pinned the Project dash.\n', exitCode: 0 });
    expect(await sandbox.primum(['project', 'rename', 'dash', 'ok'])).toMatchObject({ stdout: 'Renamed the Project dash to ok.\n', exitCode: 0 });
  });

  test('rename refuses a name that Windows keeps for a device', async () => {
    await sandbox.startServer();
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);

    for (const name of ['CON', 'nul', 'Aux', 'PRN', 'COM1', 'lpt9', 'aux.txt']) {
      const renamed = await sandbox.primum(['project', 'rename', 'app', name]);
      expect(renamed.exitCode, name).toBe(2);
      expect(renamed.stderr, name).toMatch(/^A <name> cannot be a name that Windows keeps for a device/);
    }
    expect((await sandbox.primum(['project', 'rename', 'app', 'CONSOLE'])).exitCode).toBe(0);
  });
});

describe('the hold limits', () => {
  test('a held hook call ends before the primum hook stops waiting, which ends before the Agent ends the hook', () => {
    const main = readFileSync(join(root, 'cli', 'src', 'main.rs'), 'utf8');
    const replySeconds = Number(/const HOOK_REPLY_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/.exec(main)?.[1]);
    const launch = { sessionId: 's', worktree: 'w', primum: 'p', launchFolder: 'f' };
    const hookSeconds = agentModules()
      .flatMap((module) => Object.values(module.launchFiles?.(launch) ?? {}))
      .flatMap((file) => [...file.matchAll(/"timeout": (\d+)/g)].map((match) => Number(match[1])));

    expect(replySeconds).toBeGreaterThan(0);
    expect(hookSeconds.length).toBeGreaterThan(0);
    expect(holdLimitMs).toBeLessThan(replySeconds * 1000);
    for (const seconds of hookSeconds) expect(replySeconds).toBeLessThan(seconds);
  });
});

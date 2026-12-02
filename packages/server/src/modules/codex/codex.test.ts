import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from '../../../test/harness.ts';
import { prependPath } from '../fake-git-host.ts';

const windows = process.platform === 'win32';
const fakeCodex = join(import.meta.dirname, 'fake-codex.ts');

let sandbox: Sandbox;
let argvFile: string;

// Like npm's `codex.cmd`, the Windows launcher is a batch file, so Primum starts it through
// cmd.exe. The batch file reads paths from variables: cmd.exe reads a batch file in the
// console code page, and these paths can hold letters outside it.
beforeEach(() => {
  sandbox = makeSandbox();
  const bin = join(sandbox.repos, 'fake-codex-bin');
  mkdirSync(bin, { recursive: true });
  if (windows) {
    writeFileSync(join(bin, 'codex.cmd'), '@"%PRIMUM_FAKE_CODEX_NODE%" "%PRIMUM_FAKE_CODEX%" %*\r\n');
  } else {
    writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${fakeCodex}" "$@"\n`);
    chmodSync(join(bin, 'codex'), 0o755);
  }
  prependPath(sandbox, bin);
  argvFile = join(sandbox.repos, 'codex-argv.jsonl');
  Object.assign(sandbox.env, { PRIMUM_FAKE_CODEX_NODE: process.execPath, PRIMUM_FAKE_CODEX: fakeCodex, PRIMUM_FAKE_CODEX_ARGV: argvFile });
});

afterEach(async () => {
  await sandbox.cleanUp();
});

const hookEvents = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt'];
const note = 'You are in a Primum Thread. `primum help` lists the Primum Commands you can run. Your reach is this Thread.';
const startArgs = [
  ...hookEvents.flatMap((event) => ['-c', `hooks.${event}=[{hooks=[{type='command',command='primum hook codex ${event}'}]}]`]),
  '-c',
  `developer_instructions='${note}'`,
];

const launches = (): string[][] =>
  existsSync(argvFile) ? readFileSync(argvFile, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as string[]) : [];

async function codexThread(setup?: string): Promise<void> {
  await sandbox.startServer();
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
  if (setup !== undefined) expect((await sandbox.primum(['project', 'set', 'app', '--setup', setup])).exitCode).toBe(0);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'codex', '--title', 'Codex work']);
  expect(started.stderr).toBe('');
  expect(started.stdout).toContain('Started the Thread 1 with Codex');
  if (setup !== undefined) expect(started.stdout).toContain(`setup command: ${setup} (it runs first, in the terminal)`);
  await sandbox.waitForOutput(1, 'fake codex started with 7 hooks');
}

async function type(line: string, printed: string): Promise<void> {
  await sandbox.type(1, `${line}\r`);
  await sandbox.waitForOutput(1, printed);
}

const snapshot = () => sandbox.snapshot();

const cards = async () => (await snapshot()).waits.filter((wait) => wait.threadId === 1);

describe('the Codex start command line', () => {
  test('holds only the hooks and the Primum note, and a resume adds resume --last', async () => {
    await codexThread();
    expect(launches()).toEqual([startArgs]);
    for (const arg of startArgs) expect(arg).not.toMatch(/["%\r\n]/);

    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'resume', '1'])).stdout).toBe('Resumed the Thread 1 with Codex.\n');
    await sandbox.waitForOutput(1, 'fake codex resumed with 7 hooks');
    expect(launches()).toEqual([startArgs, [...startArgs, 'resume', '--last']]);
    expect(existsSync(join(sandbox.home, 'agents', 'codex'))).toBe(false);
  });

  test('is the same after a confirmed Setup command', async () => {
    await codexThread('node -e 1');
    expect(launches()).toEqual([startArgs]);
  });
});

describe('Codex status', () => {
  test('the hooks move the status, from a shell in a home whose path holds a space', async () => {
    await codexThread();
    expect(sandbox.home).toMatch(/ /);
    const { agents, threads } = await snapshot();
    expect(agents.find((agent) => agent.id === 'codex')?.hookHint).toBe("Codex skips Primum's hooks until you trust them: type /hooks.");
    expect(threads.find((thread) => thread.id === 1)?.hooks).toBe(false);

    await type('session', 'fake codex hook SessionStart exit 0 quiet');
    expect((await snapshot()).threads.find((thread) => thread.id === 1)).toMatchObject({ hooks: true, status: null });
    expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'hook', agent: 'codex', hook: 'SessionStart', thread: 1, result: 'ok' }));

    await sandbox.type(1, 'prompt\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'stop\r');
    await sandbox.waitForStatus(1, 'finished');

    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake codex resumed');
    expect((await snapshot()).threads.find((thread) => thread.id === 1)?.hooks).toBe(true);
  });

  test('a title signal sets the status before any hook', async () => {
    await codexThread();
    await sandbox.type(1, 'title ⠋ Working\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'title Action required\r');
    await sandbox.waitForStatus(1, 'needs-me');
    expect((await snapshot()).threads.find((thread) => thread.id === 1)?.hooks).toBe(false);
  });

  test('Allow on an Approval request card reaches Codex as the allow decision', async () => {
    await codexThread();
    await type('prompt', 'fake codex hook UserPromptSubmit exit 0');
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForStatus(1, 'needs-me');
    expect(await cards()).toEqual([expect.objectContaining({ card: { kind: 'approval', tool: 'Bash', detail: 'fake command words' }, held: true })]);

    expect(await sandbox.primum(['thread', 'answer', '1', 'allow'])).toEqual({ stdout: 'Allowed the Approval request of the Thread 1.\n', stderr: '', exitCode: 0 });
    await sandbox.waitForOutput(1, 'fake codex decision PermissionRequest allow');
    expect(await cards()).toEqual([]);
    await type('done-tool', 'fake codex hook PostToolUse exit 0');
    await sandbox.waitForStatus(1, 'working');
  });

  test('Deny reaches Codex as the deny decision, and a command list shows as one line', async () => {
    await codexThread();
    await sandbox.type(1, 'ask list\r');
    await sandbox.waitForStatus(1, 'needs-me');
    expect((await cards())[0]?.card).toEqual({ kind: 'approval', tool: 'Bash', detail: 'git push origin' });
    expect((await sandbox.primum(['thread', 'answer', '1', 'deny'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake codex decision PermissionRequest deny');
  });

  test('an interrupt removes the card and sends no answer', async () => {
    await codexThread();
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForStatus(1, 'needs-me');
    await type('interrupt', 'fake codex hook Interrupt exit 0');
    await sandbox.waitForOutput(1, 'fake codex hook PermissionRequest exit 0 quiet');
    await sandbox.waitForOutput(1, 'fake codex decision none');
    await sandbox.waitForStatus(1, 'finished');
    expect(await cards()).toEqual([]);
    expect(sandbox.logLines().filter((entry) => entry['event'] === 'hold-end').map((entry) => entry['how'])).toEqual(['released']);
  });

  test('a question card has no reply and points to the terminal; its tool end clears it', async () => {
    await codexThread();
    await type('question', 'fake codex hook PreToolUse exit 0 quiet');
    await sandbox.waitForStatus(1, 'needs-me');
    expect(await cards()).toEqual([expect.objectContaining({ card: { kind: 'question', questions: [] }, held: false })]);
    expect((await sandbox.primum(['thread', 'answer', '1', '1'])).stderr).toContain('Answer in the Terminal view.');

    await type('done-tool', 'fake codex hook PostToolUse exit 0');
    await sandbox.waitForStatus(1, 'working');
    expect(await cards()).toEqual([]);
  });

  test('a crash while Codex works raises a Stop on error', async () => {
    await codexThread();
    await type('prompt', 'fake codex hook UserPromptSubmit exit 0');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'crash\r');
    await sandbox.waitForStatus(1, 'needs-me');
    expect(await cards()).toEqual([expect.objectContaining({ card: expect.objectContaining({ kind: 'error', exited: true, restart: false }) })]);
  });
});

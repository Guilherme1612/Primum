import { getEventListeners } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openStore } from '../src/store.ts';
import { openStatusBoard } from '../src/thread-status.ts';
import { makeSandbox, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function threads(...titles: string[]): Promise<void> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  for (const [index, title] of titles.entries()) {
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title])).exitCode).toBe(0);
    await sandbox.waitForOutput(index + 1, 'tick 1');
  }
}

async function line(threadId: number, text: string, done: string | RegExp): Promise<void> {
  await sandbox.type(threadId, `${text}\r`);
  await sandbox.waitForOutput(threadId, done);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

describe('the status mark', () => {
  test('fake hooks move it through working, finished and needs me, and the log holds no hook input', async () => {
    await threads('Marks');
    expect(await sandbox.status(1)).toBe('-');

    await line(1, 'work', 'fake agent hook UserPromptSubmit exit 0');
    await sandbox.waitForStatus(1, 'working');
    await line(1, 'finish', 'fake agent hook Stop exit 0');
    await sandbox.waitForStatus(1, 'finished');
    await line(1, 'busy-finish', /hook Stop exit 0[\s\S]*hook Stop exit 0/);
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForStatus(1, 'needs-me');
    await line(1, 'work', 'fake agent hook PermissionRequest exit 0 decision none');
    await sandbox.waitForStatus(1, 'working');
    await line(1, 'crash', 'fake agent hook StopFailure exit 0');
    await sandbox.waitForStatus(1, 'needs-me');

    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect(await sandbox.status(1)).toBe('-');

    const hooks = sandbox.logLines().filter((entry) => entry['event'] === 'hook');
    expect(hooks).toContainEqual(expect.objectContaining({ agent: 'fake', hook: 'PermissionRequest', thread: 1, result: 'ok' }));
    expect(hooks).toHaveLength(7);
    const raw = JSON.stringify(sandbox.logLines());
    for (const secret of ['fake prompt words', 'fake failure words', 'fake command words', 'tool_name']) expect(raw).not.toContain(secret);
  });

  test('OSC 7501 counts over the title, a hook counts over both, and the probe gets its answer', async () => {
    await threads('Signals');

    await line(1, 'probe', ':states=idle,working,done,blocked,error:kinds=permission,question,auth');

    await line(1, 'title fake working', 'fake agent got "title fake working\\r"');
    await sandbox.waitForStatus(1, 'working');
    await line(1, 'title fake idle', 'fake agent got "title fake idle\\r"');
    await sandbox.waitForStatus(1, 'finished');

    await line(1, 'osc working', 'fake agent got "osc working\\r"');
    await sandbox.waitForStatus(1, 'working');
    await line(1, 'title fake idle', /(fake agent got "title fake idle\\r"[\s\S]*){2}/);
    await settle();
    expect(await sandbox.status(1)).toBe('working');
    await line(1, 'osc blocked question', 'fake agent got "osc blocked question\\r"');
    await sandbox.waitForStatus(1, 'needs-me');
    await line(1, 'osc idle', 'fake agent got "osc idle\\r"');
    await sandbox.waitForStatus(1, '-');
    await line(1, 'osc done', 'fake agent got "osc done\\r"');
    await sandbox.waitForStatus(1, 'finished');

    await line(1, 'work', 'fake agent hook UserPromptSubmit exit 0');
    await sandbox.waitForStatus(1, 'working');
    await line(1, 'osc done', /(fake agent got "osc done\\r"[\s\S]*){2}/);
    await settle();
    expect(await sandbox.status(1)).toBe('working');
    await line(1, 'finish', 'fake agent hook Stop exit 0');
    await sandbox.waitForStatus(1, 'finished');
  });

  test('a hook with no server exits 0 at once and prints nothing', async () => {
    const hook = () => sandbox.primum(['hook', 'fake', 'Stop'], undefined, { input: '{"prompt":"words"}' });
    // The first start of a just-built program can wait on a virus scan.
    await hook();
    const started = performance.now();
    expect(await hook()).toEqual({ stdout: '', stderr: '', exitCode: 0 });
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("an Agent's reach", () => {
  test('is its own Thread: it may stop that one, and the user Commands and other Threads are refused', async () => {
    await threads('Mine', 'Other');

    await line(1, 'run help', 'fake agent ran primum help: exit 0');
    expect(sandbox.terminalOutput(1)).toContain("Stop a Thread's Agent.");
    await line(1, 'run thread stop 2', 'fake agent ran primum thread stop 2: exit 1');
    expect(sandbox.terminalOutput(1)).toContain("An Agent's reach is its own Thread: the Agent of the Thread 1 cannot act on the Thread 2.");
    await line(1, 'run project rename app web', 'fake agent ran primum project rename app web: exit 1');
    expect(sandbox.terminalOutput(1)).toContain(
      "An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum project rename`. Only the user can.",
    );
    await line(1, 'run stop --all', 'fake agent ran primum stop --all: exit 1');

    await sandbox.type(1, 'run thread stop\r');
    const stopped = async () => /^1 +app +fake +stopped /m.test((await sandbox.primum(['thread', 'list'])).stdout);
    for (let tries = 0; !(await stopped()); tries++) {
      expect(tries).toBeLessThan(100);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^2 +app +fake +running /m);
    expect((await sandbox.primum(['project', 'list'])).stdout).toMatch(/^app /m);

    const commands = sandbox.logLines().filter((entry) => entry['event'] === 'command' && entry['by'] === 'agent');
    expect(commands).toEqual([
      expect.objectContaining({ command: 'thread stop', thread: 1, result: 'refused' }),
      expect.objectContaining({ command: 'project rename', thread: 1, result: 'refused' }),
      expect.objectContaining({ command: 'stop --all', thread: 1, result: 'refused' }),
      expect.objectContaining({ command: 'thread stop', thread: 1, result: 'ok' }),
    ]);
  });

  test('a thread token Primum does not know is refused; the store keeps only its hash, and the log neither', async () => {
    await threads('Tokens');
    const stale = await sandbox.primum(['thread', 'list'], undefined, { env: { PRIMUM_THREAD_TOKEN: 'ab'.repeat(32) } });
    expect(stale).toEqual({
      stdout: '',
      stderr: 'Primum does not know the thread token of this terminal (PRIMUM_THREAD_TOKEN): its Thread is gone or runs with a new one.\n',
      exitCode: 1,
    });

    await line(1, 'run thread list', 'fake agent ran primum thread list: exit 0');
    await line(1, 'token-hash', /token hash [0-9a-f]{64}/);
    const hash = /fake agent token hash ([0-9a-f]{64})/.exec(sandbox.terminalOutput(1))?.[1];
    expect(hash).toBeDefined();
    const db = new DatabaseSync(join(sandbox.home, 'store.sqlite'), { readOnly: true });
    try {
      const columns = (db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map((column) => column.name);
      expect(columns.filter((name) => name.includes('token'))).toEqual(['token_hash']);
      expect(db.prepare('SELECT token_hash FROM threads WHERE id = 1').get()).toEqual({ token_hash: hash });
    } finally {
      db.close();
    }
    expect(JSON.stringify(sandbox.logLines())).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe('the status board', () => {
  test('a hold that ends lets go of the closed signal it shares with other holds', () => {
    const store = openStore(sandbox.home);
    try {
      const project = store.addProject({ name: 'app', path: sandbox.repos, remote: 'origin', defaultBranch: 'main', setupCommand: null, askOutward: false });
      const thread = store.addThread({
        projectId: project.id, agent: 'fake', title: 'Holds', branch: 'holds', baseBranch: 'main', worktree: sandbox.repos, agentSession: 'session', tokenHash: 'hash',
      });
      const board = openStatusBoard(store, { write() {} }, { holdMs: 60_000, onChange() {} });
      const connection = new AbortController();
      const ask = (id: string) =>
        board.hook(thread.id, { ask: { card: { kind: 'approval', tool: 'bash', detail: '' }, id, reply: () => '', untimed: true } }, connection.signal);
      for (let round = 1; round <= 12; round += 1) {
        ask(`ask-${round}`);
        const [wait] = board.waits();
        expect(board.answer(thread.id, wait!.id, { kind: 'allow' })).toBe('answered');
      }
      ask('ask-13');
      expect(getEventListeners(connection.signal, 'abort')).toHaveLength(1);
      connection.abort();
      expect(board.waits()).toEqual([expect.objectContaining({ held: false })]);
    } finally {
      store.close();
    }
  });
});

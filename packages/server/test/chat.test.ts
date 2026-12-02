import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { backfillChanges, type ChatBlock, type StoredTurn } from '../src/chat.ts';
import { makeSandbox, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function chatThreads(...titles: string[]): Promise<void> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  for (const [index, title] of titles.entries()) {
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', title])).exitCode).toBe(0);
    await sandbox.waitForOutput(index + 1, 'tick 1');
  }
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() };
}

async function chat(threadId: number, since = 0): Promise<{ version: number; turns: StoredTurn[] }> {
  const answer = await get(`/threads/${threadId}/chat?since=${since}`);
  expect(answer.status).toBe(200);
  return answer.body as { version: number; turns: StoredTurn[] };
}

const reply = (prompt: string): ChatBlock[] => [
  { kind: 'user', text: prompt },
  { kind: 'text', id: expect.stringMatching(/-reply$/) as unknown as string, parts: ['fake reply to: ', prompt] },
  { kind: 'command', id: expect.stringMatching(/-run$/) as unknown as string, command: 'echo fake', output: 'fake output', failed: false },
  { kind: 'turn-end' },
];

describe('primum thread send', () => {
  test("types the user's text into the Agent's input, and the reader saves the turn's blocks", async () => {
    await chatThreads('Chat');
    const sent = await sandbox.primum(['thread', 'send', '1', 'fix the login page']);
    expect(sent).toEqual({ stdout: 'Sent the text to the Agent of the Thread 1.\n', stderr: '', exitCode: 0 });
    await sandbox.waitForOutput(1, 'fake agent answered "fix the login page"');

    const page = await chat(1);
    expect(page.turns.map((turn) => turn.blocks)).toEqual([reply('fix the login page')]);
    expect(page.version).toBeGreaterThan(0);
    expect((await chat(1, page.version)).turns).toEqual([]);
    expect(await sandbox.status(1)).toBe('finished');
  });

  test('an Agent may send to its own Thread, and a call on another Thread is refused', async () => {
    await chatThreads('Mine', 'Other');
    await sandbox.type(1, 'run thread send hello\r');
    await sandbox.waitForOutput(1, 'fake agent ran primum thread send hello: exit 0');
    await sandbox.waitForOutput(1, 'fake agent answered "hello"');

    await sandbox.type(1, 'run thread send 2 hello\r');
    await sandbox.waitForOutput(1, 'fake agent ran primum thread send 2 hello: exit 1');
    expect(sandbox.terminalOutput(1)).toContain("An Agent's reach is its own Thread: the Agent of the Thread 1 cannot act on the Thread 2.");
    expect(sandbox.terminalOutput(2)).not.toContain('hello');
    expect((await chat(2)).turns).toEqual([]);

    const sends = sandbox.logLines().filter((entry) => entry['command'] === 'thread send');
    expect(sends).toEqual([
      expect.objectContaining({ by: 'agent', thread: 1, result: 'ok' }),
      expect.objectContaining({ by: 'agent', thread: 1, result: 'refused' }),
    ]);
  });

  test('at an Approval request the text is the "No, do this instead" answer, through the waiting hook', async () => {
    await chatThreads('Ask');
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForStatus(1, 'needs-me');
    const sent = await sandbox.primum(['thread', 'send', '1', 'use the other file']);
    expect(sent.stdout).toBe('Answered the Approval request of the Thread 1 with your text.\n');
    await sandbox.waitForOutput(1, 'fake agent was told no: "use the other file"');
    expect(sandbox.terminalOutput(1)).not.toContain('no, instead:');
    await sandbox.waitForStatus(1, 'working');
  });

  test('once no hook waits, the "No, do this instead" answer goes in as keys', async () => {
    await sandbox.startServer({ PRIMUM_TEST_HOLD_MS: '300' });
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', 'Ask late'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'tick 1');
    await sandbox.type(1, 'ask\r');
    await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision none');
    expect(await sandbox.status(1)).toBe('needs-me');
    const sent = await sandbox.primum(['thread', 'send', '1', 'use the other file']);
    expect(sent.stdout).toBe('Answered the Approval request of the Thread 1 with your text.\n');
    await sandbox.waitForOutput(1, 'fake agent answered "no, instead: use the other file"');
    await sandbox.waitForStatus(1, 'finished');
  });

  test('refuses a control character, an empty text, and a Thread whose Agent is not running', async () => {
    await chatThreads('Keys');
    const control = await sandbox.primum(['thread', 'send', '1', 'stop\u001b[2J']);
    expect(control.exitCode).toBe(2);
    expect(control.stderr).toContain('The <text> holds a control character.');
    expect((await sandbox.primum(['thread', 'send', '1', '  '])).exitCode).toBe(2);

    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    const stopped = await sandbox.primum(['thread', 'send', '1', 'hello']);
    expect(stopped).toEqual({
      stdout: '',
      stderr: 'The Agent of the Thread 1 is not running. Run `primum thread resume 1` first.\n',
      exitCode: 1,
    });
  });
});

describe('the Chat view reader', () => {
  test('an unknown block is drift: the reader stops, and the log keeps the kind name only', async () => {
    await chatThreads('Drift');
    await sandbox.primum(['thread', 'send', '1', 'first words']);
    await sandbox.waitForOutput(1, 'fake agent answered "first words"');
    await sandbox.type(1, 'drift\r');
    await sandbox.waitForOutput(1, 'fake agent sent an unknown block');
    await sandbox.primum(['thread', 'send', '1', 'later words']);
    await sandbox.waitForOutput(1, 'fake agent answered "later words"');

    expect((await chat(1)).turns.map((turn) => turn.blocks)).toEqual([reply('first words')]);
    const drift = sandbox.logLines().filter((entry) => entry['event'] === 'reader-drift');
    expect(drift).toEqual([expect.objectContaining({ thread: 1, kind: 'hologram' })]);
    expect(Object.keys(drift[0] ?? {}).sort()).toEqual(['event', 'kind', 't', 'thread']);
    const raw = JSON.stringify(sandbox.logLines());
    for (const words of ['first words', 'later words', 'fake reply', 'fake output']) expect(raw).not.toContain(words);
  });

  test('the `/` list of a Thread comes from its module, with the commands only the terminal shows', async () => {
    await chatThreads('Slash');
    const answer = await get('/threads/1/commands');
    expect(answer).toEqual({
      status: 200,
      body: {
        commands: [
          { name: 'model', description: 'Fake: pick a model', argumentHint: '[model]' },
          { name: 'fake-skill', description: 'Fake: a skill from a plugin', argumentHint: '' },
        ],
        menu: { model: 'bare' },
      },
    });
    expect((await get('/threads/9/commands')).status).toBe(404);
    expect((await get('/threads/9/chat')).status).toBe(404);
  });
});

describe('backfill from the Agent session record', () => {
  const turn = (id: string, position: number, text: string): StoredTurn => ({
    id,
    position,
    version: 1,
    blocks: [{ kind: 'user', text }],
  });

  test('replaces a turn that differs, in its place, and puts a missing turn between its neighbours', () => {
    const stored = [turn('a', 1, 'one'), turn('c', 2, 'three')];
    const record = [
      { id: 'a', blocks: [{ kind: 'user', text: 'one' }, { kind: 'turn-end' }] as ChatBlock[] },
      { id: 'b', blocks: [{ kind: 'user', text: 'two' }] as ChatBlock[] },
      { id: 'c', blocks: [{ kind: 'user', text: 'three' }] as ChatBlock[] },
      { id: 'd', blocks: [{ kind: 'user', text: 'four' }] as ChatBlock[] },
    ];
    expect(backfillChanges(stored, record)).toEqual([
      { turn: record[0], position: 1 },
      { turn: record[1], position: 1.5 },
      { turn: record[3], position: 3 },
    ]);
  });

  test('fills an empty Chat view in the order of the record', () => {
    const record = ['x', 'y'].map((id) => ({ id, blocks: [{ kind: 'user', text: id }] as ChatBlock[] }));
    expect(backfillChanges([], record).map(({ position }) => position)).toEqual([1, 2]);
  });
});

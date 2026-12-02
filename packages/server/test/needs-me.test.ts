import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function thread(env: NodeJS.ProcessEnv = {}): Promise<void> {
  await sandbox.startServer(env);
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Waits'])).exitCode).toBe(0);
  await sandbox.waitForOutput(1, 'tick 1');
}

async function ask(text: string): Promise<void> {
  await sandbox.type(1, `${text}\r`);
  await sandbox.waitForStatus(1, 'needs-me');
}

async function waitForLog(event: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (sandbox.logLines().filter((entry) => entry['event'] === event).length < count) {
    if (Date.now() > deadline) throw new Error(`The logs do not hold ${count} ${event} lines.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const answer = (...args: string[]) => sandbox.primum(['thread', 'answer', '1', ...args]);
const holdEnds = () => sandbox.logLines().filter((entry) => entry['event'] === 'hold-end').map((entry) => entry['how']);

describe('primum thread answer', () => {
  test('allows an Approval request through the waiting hook; an Agent may not answer', async () => {
    await thread();
    await ask('ask');

    await sandbox.type(1, 'run thread answer 1 allow\r');
    await sandbox.waitForOutput(1, 'fake agent ran primum thread answer 1 allow: exit 1');
    expect(sandbox.terminalOutput(1)).toContain(
      "An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum thread answer`. Only the user can.",
    );
    expect(await sandbox.status(1)).toBe('needs-me');

    expect(await answer('allow')).toEqual({ stdout: 'Allowed the Approval request of the Thread 1.\n', stderr: '', exitCode: 0 });
    await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision allow');
    await sandbox.waitForOutput(1, 'fake agent ran fake-call-1');
    await sandbox.waitForStatus(1, 'working');
    expect(holdEnds()).toEqual(['answer']);
  });

  test('the first answer wins: a second one, from the card or the terminal, sends nothing', async () => {
    await thread();
    await ask('ask');
    expect((await answer('deny', '--card', '1')).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision deny');
    expect(sandbox.terminalOutput(1)).toContain('fake agent was told no\r\n');
    const again = await answer('allow', '--card', '1');
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain('The card 1 of the Thread 1 is gone: it was answered, or the Agent went on.');
    expect(sandbox.terminalOutput(1).match(/decision/g)).toHaveLength(1);
  });

  test('when the terminal answers first, the card clears and the hook gets no decision', async () => {
    await thread();
    await ask('ask');
    await sandbox.type(1, 'yes\r');
    await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision none');
    await sandbox.waitForOutput(1, 'fake agent ran fake-call-1');
    await sandbox.waitForStatus(1, 'working');
    const late = await answer('allow', '--card', '1');
    expect(late.exitCode).toBe(1);
    expect(late.stderr).toContain('is gone');
    expect(holdEnds()).toEqual(['released']);
  });

  test('a hold that reaches its limit gives no decision, and the card then points to the Terminal view', async () => {
    await thread({ PRIMUM_TEST_HOLD_MS: '400' });
    await ask('ask');
    await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision none');
    expect(await sandbox.status(1)).toBe('needs-me');
    const late = await answer('allow');
    expect(late.exitCode).toBe(1);
    expect(late.stderr).toContain('The Agent of the Thread 1 asks in its terminal now. Answer in the Terminal view.');
    expect(holdEnds()).toEqual(['limit']);
    await sandbox.type(1, 'yes\r');
    await sandbox.waitForStatus(1, 'working');
  });

  test('answers a Question with an option, and refuses an answer that does not fit', async () => {
    await thread();
    await ask('question');
    expect((await answer('allow')).exitCode).toBe(2);
    expect((await answer('3')).stderr).toContain('Question 1 has 2 options.');
    expect((await answer('1,2')).stderr).toContain('Question 1 takes one option.');
    expect(await answer('2')).toEqual({ stdout: 'Answered the Question of the Thread 1.\n', stderr: '', exitCode: 0 });
    await sandbox.waitForOutput(1, 'fake agent got the answers {"Which color?":"Blue"}');
    await sandbox.waitForStatus(1, 'working');
  });

  test("a subagent's Approval request gets its own card", async () => {
    await thread();
    await sandbox.type(1, 'work\r');
    await sandbox.waitForStatus(1, 'working');
    await ask('ask-sub');
    await sandbox.type(1, 'ask\r');
    await waitForLog('wait-open', 2);
    const opened = sandbox.logLines().filter((entry) => entry['event'] === 'wait-open');
    expect(opened).toEqual([
      expect.objectContaining({ card: 1, kind: 'approval', subagent: true }),
      expect.objectContaining({ card: 2, kind: 'approval', subagent: false }),
    ]);
    expect((await answer('allow')).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent ran fake-call-1');
    expect(await sandbox.status(1)).toBe('needs-me');
    expect((await answer('deny')).exitCode).toBe(0);
    await sandbox.waitForOutput(1, /decision allow[\s\S]*decision deny/);
    await sandbox.waitForStatus(1, 'working');
  });
});

describe('a Stop on error', () => {
  test('shows after StopFailure and the exit of the Agent, and clears on resume', async () => {
    await thread();
    await sandbox.type(1, 'crash\r');
    await sandbox.waitForStatus(1, 'needs-me');
    await waitForLog('terminal-exit', 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await sandbox.status(1)).toBe('needs-me');
    expect(sandbox.logLines().filter((entry) => entry['event'] === 'wait-open')).toEqual([expect.objectContaining({ kind: 'error' })]);
    expect((await answer('allow')).stderr).toContain('The Thread 1 has no Approval request or Question.');
    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    expect(await sandbox.status(1)).toBe('-');
  });

  test('shows when the Agent exits on its own while it works, but not after a finished turn', async () => {
    await thread();
    await sandbox.type(1, 'work\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(1, 'die\r');
    await sandbox.waitForStatus(1, 'needs-me');
    expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'wait-open', kind: 'error' }));

    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent resumed');
    await sandbox.type(1, 'finish\r');
    await sandbox.waitForStatus(1, 'finished');
    await sandbox.type(1, 'die\r');
    await waitForLog('terminal-exit', 2);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await sandbox.status(1)).toBe('finished');
  });

  test('a stop by the user is no Stop on error', async () => {
    await thread();
    await sandbox.type(1, 'work\r');
    await sandbox.waitForStatus(1, 'working');
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await sandbox.status(1)).toBe('-');
    expect(sandbox.logLines()).not.toContainEqual(expect.objectContaining({ event: 'wait-open' }));
  });
});

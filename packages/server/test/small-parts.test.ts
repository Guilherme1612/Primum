import { existsSync, linkSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function project(): Promise<void> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
}

async function thread(title: string): Promise<{ id: number; worktree: string }> {
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title]);
  expect(started.exitCode).toBe(0);
  const id = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(id, 'fake agent started session');
  return { id, worktree: /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '' };
}

function runFile(): { port: number; token: string } {
  return JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
}

const threadOf = async (id: number) => (await sandbox.snapshot()).threads.find((one) => one.id === id);

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

async function agentRuns(threadId: number, args: string, exitCode: number): Promise<string> {
  await sandbox.type(threadId, `run ${args}\r`);
  return sandbox.waitForOutput(threadId, `fake agent ran primum ${args}: exit ${exitCode}`);
}

const settingsFile = () => join(sandbox.home, 'settings.json');
const shellOutput = (threadId: number) => {
  const file = join(sandbox.home, 'terminals', `shell-${threadId}.log`);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

async function typeInShell(threadId: number, text: string): Promise<void> {
  const { port, token } = runFile();
  const response = await fetch(`http://127.0.0.1:${port}/threads/${threadId}/shell/input`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ data: text }),
  });
  expect(response.status).toBe(200);
}

const reachRefusal = (from: number, to: number) => `An Agent's reach is its own Thread: the Agent of the Thread ${from} cannot act on the Thread ${to}.`;

describe('primum settings set', () => {
  test('a new Worktree folder applies to the next Thread only, and the file keeps the keys Primum does not know', async () => {
    await project();
    writeFileSync(settingsFile(), JSON.stringify({ theme: 'mine', promptBox: 'line' }));
    const first = await thread('First');
    expect(realpathSync.native(first.worktree).startsWith(realpathSync.native(sandbox.home))).toBe(true);

    const folder = join(sandbox.repos, 'elsewhere');
    // A second name of the old file: the set replaces the file whole, so this one keeps the old text.
    const before = join(sandbox.repos, 'settings-before.json');
    linkSync(settingsFile(), before);
    const set = await sandbox.primum(['settings', 'set', 'worktreeFolder', folder]);
    expect(set.exitCode).toBe(0);
    expect(set.stdout).toContain(`Set worktreeFolder to ${folder}.`);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual({ theme: 'mine', promptBox: 'line', worktreeFolder: folder });
    expect(JSON.parse(readFileSync(before, 'utf8'))).toEqual({ theme: 'mine', promptBox: 'line' });
    expect(readdirSync(sandbox.home).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const second = await thread('Second');
    expect(realpathSync.native(second.worktree)).toContain(realpathSync.native(folder));
    expect(existsSync(first.worktree)).toBe(true);
    // The first Thread kept its path: archive finds and removes its worktree there.
    expect((await sandbox.primum(['thread', 'archive', String(first.id)])).exitCode).toBe(0);
    expect(existsSync(first.worktree)).toBe(false);
    expect(existsSync(second.worktree)).toBe(true);

    expect((await sandbox.primum(['settings', 'set', 'worktreeFolder', ''])).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual({ theme: 'mine', promptBox: 'line' });
    const third = await thread('Third');
    expect(realpathSync.native(third.worktree).startsWith(realpathSync.native(sandbox.home))).toBe(true);

    // The log names the key, never the value.
    const sets = sandbox.logLines().filter((line) => line['event'] === 'settings-set');
    expect(sets).toEqual([expect.objectContaining({ key: 'worktreeFolder' }), expect.objectContaining({ key: 'worktreeFolder' })]);
    expect(JSON.stringify(sandbox.logLines())).not.toContain('elsewhere');
  });

  test('a hand edit of settings.json reaches the snapshot with no restart', async () => {
    await project();
    expect((await sandbox.snapshot()).promptBox).toBe('dock');
    writeFileSync(settingsFile(), JSON.stringify({ promptBox: 'line' }));
    await until(async () => (await sandbox.snapshot()).promptBox === 'line', 'the snapshot shows the line prompt box');
    expect((await sandbox.primum(['settings', 'set', 'promptBox', 'dock'])).exitCode).toBe(0);
    expect((await sandbox.snapshot()).promptBox).toBe('dock');
  });

  test('a hand edit that does not parse, or holds a bad value, keeps the last good settings, and the log says so', async () => {
    await project();
    const folder = join(sandbox.repos, 'kept');
    writeFileSync(settingsFile(), JSON.stringify({ promptBox: 'line', worktreeFolder: folder }));
    await until(async () => (await sandbox.snapshot()).promptBox === 'line', 'the snapshot shows the line prompt box');
    const bad = () => sandbox.logLines().filter((line) => line['event'] === 'settings-bad');

    writeFileSync(settingsFile(), '{ "promptBox": "line", }');
    await until(() => bad().length > 0, 'the log names a file that does not parse');
    expect(new Set(bad().map((line) => line['key']))).toEqual(new Set([null]));
    expect((await sandbox.snapshot()).promptBox).toBe('line');

    writeFileSync(settingsFile(), JSON.stringify({ promptBox: 'dock', worktreeFolder: 'relative/wt' }));
    await until(async () => (await sandbox.snapshot()).promptBox === 'dock', 'the snapshot shows the dock prompt box');
    expect(bad()).toContainEqual(expect.objectContaining({ key: 'worktreeFolder' }));
    const kept = await thread('Kept');
    expect(realpathSync.native(kept.worktree)).toContain(realpathSync.native(folder));
  });

  test('refuses a wrong key or value, and a file that is not one JSON object', async () => {
    await project();
    const wrongKey = await sandbox.primum(['settings', 'set', 'colour', 'red']);
    expect(wrongKey.exitCode).toBe(2);
    expect(wrongKey.stderr).toContain('There is no setting colour.');
    expect((await sandbox.primum(['settings', 'set', 'promptBox', 'side'])).stderr).toContain('promptBox is dock or line.');
    expect((await sandbox.primum(['settings', 'set', 'worktreeFolder', 'relative/wt'])).stderr).toContain('worktreeFolder is a full path');

    writeFileSync(settingsFile(), '{ not json');
    const broken = await sandbox.primum(['settings', 'set', 'promptBox', 'line']);
    expect(broken.exitCode).toBe(1);
    expect(broken.stderr).toContain('does not hold one JSON object');
    expect(readFileSync(settingsFile(), 'utf8')).toBe('{ not json');
  });

  test('an Agent cannot run it: the call with a thread token is refused and the file stays', async () => {
    await project();
    await thread('Agent');
    const output = await agentRuns(1, 'settings set promptBox line', 1);
    expect(output).toContain("An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum settings set`. Only the user can.");
    expect(existsSync(settingsFile())).toBe(false);
    expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ command: 'settings set', by: 'agent', thread: 1, result: 'refused' }));
  });
});

describe('primum thread rename and primum thread pin', () => {
  test('the user renames and pins any Thread; archive unpins it', async () => {
    await project();
    await thread('Old');
    const renamed = await sandbox.primum(['thread', 'rename', '1', 'Fix the login page']);
    expect(renamed).toEqual({ stdout: 'Renamed the Thread 1 to "Fix the login page".\n', stderr: '', exitCode: 0 });
    expect((await sandbox.primum(['thread', 'rename', '1', ' '])).exitCode).toBe(2);

    expect((await sandbox.primum(['thread', 'pin', '1'])).stdout).toBe('Pinned the Thread 1.\n');
    expect((await sandbox.primum(['thread', 'pin', '1'])).stdout).toBe('The Thread 1 is already pinned.\n');
    expect(await threadOf(1)).toMatchObject({ title: 'Fix the login page', pinned: true });
    expect((await sandbox.primum(['thread', 'pin', '1', '--off'])).stdout).toBe('Unpinned the Thread 1.\n');
    expect((await sandbox.primum(['thread', 'pin', '1'])).exitCode).toBe(0);

    expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);
    expect(await threadOf(1)).toMatchObject({ pinned: false });
    expect((await sandbox.primum(['thread', 'pin', '1'])).exitCode).toBe(1);

    // The log holds no title.
    expect(JSON.stringify(sandbox.logLines())).not.toContain('login page');
  });

  test('an Agent renames and pins its own Thread, and a call on another Thread is refused', async () => {
    await project();
    await thread('Mine');
    await thread('Other');
    await agentRuns(1, 'thread rename Renamed', 0);
    await agentRuns(1, 'thread pin', 0);
    expect(await threadOf(1)).toMatchObject({ title: 'Renamed', pinned: true });

    expect(await agentRuns(1, 'thread rename 2 Taken', 1)).toContain(reachRefusal(1, 2));
    expect(await agentRuns(1, 'thread pin 2', 1)).toContain(reachRefusal(1, 2));
    expect(await threadOf(2)).toMatchObject({ title: 'Other', pinned: false });
  });
});

describe('primum shell open', () => {
  test('opens the Thread shell in the Thread worktree, refuses a second one, and ends it with the Thread', async () => {
    await project();
    const { worktree } = await thread('Shell');
    const opened = await sandbox.primum(['shell', 'open', '1']);
    expect(opened).toEqual({ stdout: `Opened the Thread shell of the Thread 1 in ${worktree}.\n`, stderr: '', exitCode: 0 });
    expect(await threadOf(1)).toMatchObject({ shell: true });

    const again = await sandbox.primum(['shell', 'open', '1']);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain('The Thread 1 has its Thread shell open already; a Thread has one at most.');

    // The shell stands in the Thread worktree, and raises no status.
    await typeInShell(1, process.platform === 'win32' ? 'cd\r' : 'pwd\r');
    await until(() => shellOutput(1).includes(worktree), `the Thread shell prints ${worktree}`);
    expect(await sandbox.status(1)).toBe('-');
    expect(sandbox.terminalOutput(1)).not.toContain(process.platform === 'win32' ? '\ncd' : 'pwd');

    // `exit` closes it; then it opens again.
    await typeInShell(1, 'exit\r');
    await until(async () => (await threadOf(1))?.shell === false, 'the Thread shell closes');
    expect((await sandbox.primum(['shell', 'open', '1'])).exitCode).toBe(0);
    expect(await threadOf(1)).toMatchObject({ shell: true });

    expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);
    expect(existsSync(worktree)).toBe(false);
    expect(await threadOf(1)).toMatchObject({ shell: false });
    expect(existsSync(join(sandbox.home, 'terminals', 'shell-1.log'))).toBe(false);
    expect((await sandbox.primum(['shell', 'open', '1'])).exitCode).toBe(1);
  });

  test('an Agent opens the shell of its own Thread, and a call on another Thread is refused', async () => {
    await project();
    await thread('Mine');
    await thread('Other');
    await agentRuns(1, 'shell open', 0);
    expect(await agentRuns(1, 'shell open 2', 1)).toContain(reachRefusal(1, 2));
    const threads = (await sandbox.snapshot()).threads;
    expect(threads.map(({ id, shell }) => ({ id, shell }))).toEqual([{ id: 1, shell: true }, { id: 2, shell: false }]);
    await typeInShell(1, 'exit\r');
    await until(async () => (await threadOf(1))?.shell === false, 'the Thread shell closes');
  });
});

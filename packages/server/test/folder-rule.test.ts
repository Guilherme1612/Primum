import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeSandbox, type Ran, type Sandbox } from './harness.ts';

// A `primum` call with no thread token acts as the Thread whose Thread worktree holds its
// folder, and has the user's full rights anywhere else.

let sandbox: Sandbox;
let one: string;
let outside: string;

const windows = process.platform === 'win32';

function link(path: string, target: string): void {
  if (windows) execFileSync('cmd', ['/d', '/c', 'mklink', '/J', path, target], { windowsHide: true, stdio: 'ignore' });
  else symlinkSync(target, path, 'dir');
}

beforeAll(async () => {
  sandbox = makeSandbox();
  await sandbox.startServer();
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'One']);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Two'])).exitCode).toBe(0);
  one = /^ {2}worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '';
  outside = join(sandbox.repos, 'outside');
  mkdirSync(join(one, 'sub'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(`${one}-x`, { recursive: true });
  link(join(sandbox.repos, 'link to one'), one);
  link(join(one, 'link out'), outside);
});

afterAll(async () => {
  await sandbox.cleanUp();
});

// The same call straight to the server, with the folder as given: no `primum` program
// resolves it first.
async function sent(argv: string[], cwd: string): Promise<Ran> {
  const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
  const response = await fetch(`http://127.0.0.1:${port}/cli`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ argv, cwd }),
  });
  return (await response.json()) as Ran;
}

const asThreadOne = (ran: Ran) => {
  expect(ran.stderr).toBe("An Agent's reach is its own Thread: the Agent of the Thread 1 cannot act on the Thread 2.\n");
  expect(ran.exitCode).toBe(1);
};
const asUser = (ran: Ran) => {
  expect(ran).toMatchObject({ stderr: '', exitCode: 0 });
  expect(ran.stdout).toMatch(/Thread 2\b/);
};

describe('the folder rule for a call with no thread token', () => {
  test('inside a Thread worktree, a call acts as that Thread', async () => {
    asThreadOne(await sandbox.primum(['thread', 'pin', '2'], one));
    asThreadOne(await sandbox.primum(['thread', 'pin', '2'], join(one, 'sub')));
    expect((await sandbox.primum(['thread', 'pin'], join(one, 'sub'))).stdout).toBe('Pinned the Thread 1.\n');
    const rename = await sandbox.primum(['project', 'rename', 'app', 'other'], one);
    expect(rename.stderr).toBe("An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum project rename`. Only the user can.\n");
    expect(sandbox.logLines().filter((line) => line['event'] === 'command').at(-1)).toMatchObject({ by: 'user-cli', thread: 1, result: 'refused' });
  });

  test('outside every Thread worktree, a call has full rights', async () => {
    asUser(await sandbox.primum(['thread', 'pin', '2'], sandbox.repos));
    asUser(await sandbox.primum(['thread', 'pin', '2', '--off'], dirname(one)));
    asUser(await sandbox.primum(['thread', 'pin', '2'], `${one}-x`));
    asUser(await sandbox.primum(['thread', 'pin', '2', '--off'], outside));
    asUser(await sandbox.primum(['thread', 'pin', '2'], join(sandbox.repos, 'link to one', '..')));
  });

  test('a link into a worktree leads inside, and a link out of one keeps the reach limit', async () => {
    asThreadOne(await sandbox.primum(['thread', 'pin', '2'], join(sandbox.repos, 'link to one')));
    asThreadOne(await sandbox.primum(['thread', 'pin', '2'], join(one, 'link out')));
    asThreadOne(await sent(['thread', 'pin', '2'], join(sandbox.repos, 'link to one', 'sub')));
    asThreadOne(await sent(['thread', 'pin', '2'], join(one, 'link out')));
    asUser(await sent(['thread', 'pin', '2'], outside));
  });

  test('a folder that only looks inside or outside counts by its real path', async () => {
    asThreadOne(await sent(['thread', 'pin', '2'], `${one}${sep}sub${sep}..`));
    asThreadOne(await sent(['thread', 'pin', '2'], `${outside}${sep}..${sep}..${sep}${basename(sandbox.repos)}${sep}link to one`));
    asUser(await sent(['thread', 'pin', '2'], `${one}${sep}..`));
    asUser(await sent(['thread', 'pin', '2', '--off'], `${one}-x`));
    asUser(await sent(['thread', 'pin', '2'], `${one}-gone`));
    asUser(await sent(['thread', 'pin', '2', '--off'], `${one}${sep}..${sep}${basename(one)}-x`));
    asUser(await sent(['thread', 'pin', '2'], `${one}${sep}sub${sep}..${sep}..${sep}${basename(one)}-x`));
  });

  test.runIf(windows)('on Windows, another letter case is the same folder', async () => {
    asThreadOne(await sandbox.primum(['thread', 'pin', '2'], one.toUpperCase()));
    asThreadOne(await sent(['thread', 'pin', '2'], one.toUpperCase()));
    asThreadOne(await sent(['thread', 'pin', '2'], join(one.toLowerCase(), 'SUB')));
  });

  test('a click from the window has full rights, even from inside a Thread worktree', async () => {
    const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
    const response = await fetch(`http://127.0.0.1:${port}/cli`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ argv: ['thread', 'pin', '2'], cwd: one, by: 'click' }),
    });
    asUser((await response.json()) as Ran);
  });
});

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, stopTerminalHost, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function project(name = 'app'): Promise<string> {
  await sandbox.startServer();
  const clone = sandbox.clone(name);
  const added = await sandbox.primum(['project', 'add', clone]);
  expect(added.exitCode, added.stderr).toBe(0);
  return realpathSync.native(clone);
}

function worktreeOf(projectName: string, folder: string): string {
  return join(realpathSync.native(sandbox.home), 'worktrees', projectName, folder);
}

function plain(output: string): string {
  return output
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r?\n/g, '');
}

function mainCheckoutState(mainCheckout: string): { status: string; head: string; branch: string } {
  return {
    status: sandbox.git(mainCheckout, ['status', '--porcelain']),
    head: sandbox.git(mainCheckout, ['rev-parse', 'HEAD']).trim(),
    branch: sandbox.git(mainCheckout, ['branch', '--show-current']).trim(),
  };
}

describe('primum thread new', () => {
  test('starts the Agent on a new branch from the Base branch, in its own Thread worktree, and leaves the Main checkout alone', async () => {
    const mainCheckout = await project();
    const before = mainCheckoutState(mainCheckout);

    const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Fix the login page!']);
    const worktree = worktreeOf('app', 'fix-the-login-page');
    expect(started).toEqual({
      stdout: [
        'Started the Thread 1 with Fake agent on the new branch fix-the-login-page from main.',
        `  worktree: ${worktree}`,
        '  setup command: none found',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });

    const output = plain(await sandbox.waitForOutput(1, 'tick 2'));
    expect(output).toMatch(/fake agent started session [0-9a-f-]{36}/);
    expect(output).toContain(`folder: ${worktree}`);
    expect(sandbox.git(worktree, ['branch', '--show-current']).trim()).toBe('fix-the-login-page');
    expect(sandbox.git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(before.head);
    expect(mainCheckoutState(mainCheckout)).toEqual(before);

    const second = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Fix the login page!']);
    expect(second.stdout).toContain('on the new branch fix-the-login-page-2 from main.');

    const listed = await sandbox.primum(['thread', 'list']);
    expect(listed.stdout.split('\n')).toEqual([
      'ID  PROJECT  AGENT  STATE    STATUS  BRANCH                TITLE',
      '1   app      fake   running  -       fix-the-login-page    Fix the login page!',
      '2   app      fake   running  -       fix-the-login-page-2  Fix the login page!',
      '',
    ]);
  });

  test('uses an existing branch that no Live thread uses, local or only on the remote', async () => {
    const mainCheckout = await project();
    sandbox.git(mainCheckout, ['branch', 'feature/old']);
    sandbox.git(mainCheckout, ['push', '--quiet', 'origin', 'main:refs/heads/remote-only']);

    const local = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Old work', '--branch', 'feature/old']);
    expect(local.stdout).toContain('Started the Thread 1 with Fake agent on the branch feature/old.');
    expect(local.stdout).toContain(`worktree: ${worktreeOf('app', 'feature-old')}`);
    expect(sandbox.git(worktreeOf('app', 'feature-old'), ['branch', '--show-current']).trim()).toBe('feature/old');

    const remote = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Remote work', '--branch', 'remote-only']);
    expect(remote.stdout).toContain('on the branch remote-only.');
    expect(sandbox.git(worktreeOf('app', 'remote-only'), ['rev-parse', '--abbrev-ref', '@{upstream}']).trim()).toBe('origin/remote-only');

    const clash = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Clash', '--branch', 'feature-old']);
    expect(clash.stdout).toContain('on the new branch feature-old from main.');
    expect(clash.stdout).toContain(`worktree: ${worktreeOf('app', 'feature-old-2')}`);
  });

  test('refuses a branch that a Live thread uses, and turns git refusing the Main checkout branch into a clear message', async () => {
    const mainCheckout = await project();
    const before = mainCheckoutState(mainCheckout);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'One', '--branch', 'shared'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);

    expect(await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Two', '--branch', 'shared'])).toEqual({
      stdout: '',
      stderr: 'The branch shared already has the Live thread 1 (One). A branch has one Live thread at most.\n',
      exitCode: 1,
    });
    expect(await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Main', '--branch', 'main'])).toEqual({
      stdout: '',
      stderr: `The branch main is checked out in the Main checkout (${mainCheckout}). Switch the Main checkout to another branch, or pick another branch.\n`,
      exitCode: 1,
    });

    const unknownAgent = await sandbox.primum(['thread', 'new', 'app', '--agent', 'robot', '--title', 'X']);
    expect(unknownAgent.exitCode).toBe(1);
    expect(unknownAgent.stderr).toMatch(/^There is no Agent robot\. Pick one of: .*fake/);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'X', '--base', 'nope'])).stderr).toBe(
      'The Base branch nope is not in app.\n',
    );
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake'])).exitCode).toBe(2);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'X', '--branch', 'bad..name'])).stderr).toBe(
      'bad..name is not a valid branch name.\n',
    );

    expect((await sandbox.primum(['thread', 'list'])).stdout.split('\n')).toHaveLength(3);
    expect(mainCheckoutState(mainCheckout)).toEqual(before);
  });

  test('refuses a --branch that git reads as another branch, and makes no branch', async () => {
    const mainCheckout = await project();
    sandbox.git(mainCheckout, ['switch', '--quiet', '-c', 'side']);
    sandbox.git(mainCheckout, ['switch', '--quiet', 'main']);
    sandbox.git(mainCheckout, ['branch', '--quiet', '-D', 'side']);

    expect(await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'X', '--branch', '@{-1}'])).toEqual({
      stdout: '',
      stderr: '@{-1} is not a valid branch name.\n',
      exitCode: 1,
    });
    expect(sandbox.git(mainCheckout, ['branch', '--format=%(refname:short)']).trim()).toBe('main');
  });

  test('a --branch that differs from a branch only in letter case leaves that branch alone', async () => {
    const mainCheckout = await project();

    const ran = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'X', '--branch', 'MAIN']);

    if (ran.exitCode !== 0) expect(ran.stderr).toBe('git reads the branch name MAIN as a branch that is already there. Give another --branch.\n');
    expect(sandbox.git(mainCheckout, ['branch', '--format=%(refname:short)']).split('\n')).toContain('main');
  });
});

describe('the Setup command', () => {
  test('a suggested one does not run; once confirmed, it runs in the new Thread worktree before the Agent starts', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('shop');
    writeFileSync(join(clone, 'package.json'), JSON.stringify({
      name: 'shop',
      version: '1.0.0',
      private: true,
      scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'setup-ran.txt\', process.cwd())"' },
    }));
    writeFileSync(join(clone, 'package-lock.json'), JSON.stringify({
      name: 'shop',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: 'shop', version: '1.0.0' } },
    }));
    sandbox.git(clone, ['add', '.']);
    sandbox.git(clone, ['commit', '--quiet', '-m', 'npm project']);
    sandbox.git(clone, ['push', '--quiet', 'origin', 'main']);

    const added = await sandbox.primum(['project', 'add', clone]);
    expect(added.stdout).toContain('  setup command: npm ci (suggested; it runs once you confirm it: primum project set shop --confirm-setup)\n');

    const unconfirmed = await sandbox.primum(['thread', 'new', 'shop', '--agent', 'fake', '--title', 'Before']);
    expect(unconfirmed.stdout).toContain('setup command: npm ci (suggested;');
    await sandbox.waitForOutput(1, 'tick 1');
    expect(existsSync(join(worktreeOf('shop', 'before'), 'setup-ran.txt'))).toBe(false);

    expect(await sandbox.primum(['project', 'set', 'shop', '--confirm-setup'])).toEqual({
      stdout: 'The Project shop now runs `npm ci` in each new Thread worktree.\n',
      stderr: '',
      exitCode: 0,
    });
    const confirmed = await sandbox.primum(['thread', 'new', 'shop', '--agent', 'fake', '--title', 'After']);
    expect(confirmed.stdout).toContain('  setup command: npm ci (it runs first, in the terminal)\n');
    const output = await sandbox.waitForOutput(2, 'tick 1');
    const worktree = worktreeOf('shop', 'after');
    expect(readFileSync(join(worktree, 'setup-ran.txt'), 'utf8')).toBe(worktree);
    expect(output.indexOf('postinstall')).toBeGreaterThanOrEqual(0);
    expect(output.indexOf('postinstall')).toBeLessThan(output.indexOf('fake agent started'));
    expect(existsSync(join(clone, 'setup-ran.txt'))).toBe(false);
    expect(existsSync(join(worktreeOf('shop', 'before'), 'setup-ran.txt'))).toBe(false);
  });

  test('project set stores a Setup command, clears it, and refuses to confirm a suggestion that is not there', async () => {
    await project();
    expect((await sandbox.primum(['project', 'set', 'app', '--confirm-setup'])).stderr).toBe(
      'The Project app has no suggested Setup command. Set one with --setup "<command>".\n',
    );
    expect((await sandbox.primum(['project', 'set', 'app', '--setup', 'node -e 1'])).stdout).toBe(
      'The Project app now runs `node -e 1` in each new Thread worktree.\n',
    );
    expect((await sandbox.primum(['project', 'set', 'app', '--setup', ''])).stdout).toBe('The Project app has no Setup command now.\n');
    expect((await sandbox.primum(['project', 'set', 'app'])).exitCode).toBe(2);
    expect((await sandbox.primum(['project', 'set', 'nope', '--setup', 'x'])).exitCode).toBe(1);
  });
});

describe('primum thread stop, thread resume and stop --all', () => {
  test('stop ends the Agent, resume opens the same Agent session again, and the saved output keeps both', async () => {
    await project();
    await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Work']);
    const first = plain(await sandbox.waitForOutput(1, 'tick 2'));
    const session = /fake agent started session ([0-9a-f-]{36})/.exec(first)?.[1];
    expect(session).toBeDefined();

    expect(await sandbox.primum(['thread', 'stop', '1'])).toEqual({ stdout: 'Stopped the Agent of the Thread 1.\n', stderr: '', exitCode: 0 });
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +stopped /m);
    expect((await sandbox.primum(['thread', 'stop', '1'])).stdout).toBe('The Agent of the Thread 1 was not running.\n');
    const stoppedOutput = sandbox.terminalOutput(1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(sandbox.terminalOutput(1)).toBe(stoppedOutput);

    expect(await sandbox.primum(['thread', 'resume', '1'])).toEqual({ stdout: 'Resumed the Thread 1 with Fake agent.\n', stderr: '', exitCode: 0 });
    const resumed = plain(await sandbox.waitForOutput(1, `fake agent resumed session ${session}`));
    expect(resumed.startsWith(plain(stoppedOutput))).toBe(true);
    expect((await sandbox.primum(['thread', 'resume', '1'])).stderr).toBe('The Agent of the Thread 1 is already running.\n');

    expect((await sandbox.primum(['thread', 'stop'], worktreeOf('app', 'work'))).stdout).toBe('Stopped the Agent of the Thread 1.\n');
    expect((await sandbox.primum(['thread', 'stop'])).exitCode).toBe(2);
    expect((await sandbox.primum(['thread', 'stop', '9'])).stderr).toBe('There is no Thread 9. Run `primum thread list` to see them.\n');
  });

  test('stop --all stops every running Agent', async () => {
    await project();
    for (const title of ['One', 'Two', 'Three']) await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title]);
    await sandbox.primum(['thread', 'stop', '2']);
    await sandbox.waitForOutput(3, 'tick 1');

    expect(await sandbox.primum(['stop', '--all'])).toEqual({ stdout: 'Stopped 2 Agents.\n', stderr: '', exitCode: 0 });
    const listed = (await sandbox.primum(['thread', 'list'])).stdout;
    expect(listed.match(/ stopped /g)).toHaveLength(3);
    expect((await sandbox.primum(['stop', '--all'])).stdout).toBe('No Agent was running.\n');
  });

  test('the saved output outlives the terminal host, and resume starts a new host', async () => {
    await project();
    await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Survive']);
    await sandbox.waitForOutput(1, 'tick 2');

    await stopTerminalHost(sandbox.home);
    expect(sandbox.terminalOutput(1)).toContain('tick 2');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +exited /m);

    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    const output = await sandbox.waitForOutput(1, 'fake agent resumed session');
    expect(output.indexOf('tick 2')).toBeLessThan(output.indexOf('fake agent resumed session'));
  });
});

describe('the terminal', () => {
  test('the saved output keeps the last 10,000 lines', async () => {
    sandbox.env['PRIMUM_FAKE_AGENT_LINES'] = '12000';
    await project();
    await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Long']);
    await sandbox.waitForOutput(1, 'tick 1');

    const file = sandbox.terminalOutput(1);
    expect(file.split('\n').length - 1).toBeLessThanOrEqual(11_000);
    expect(file).toContain('line 12000');
    expect(file).not.toMatch(/\bline 1\r?\n/);

    const stream = await openTerminal(1);
    try {
      const saved = await stream.next();
      expect(saved.event).toBe('output');
      expect((saved.data as string).split('\n').length - 1).toBe(10_000);
    } finally {
      stream.close();
    }
  });

  test('the server relays the output and takes keys, with its own token only, and logs no terminal content', async () => {
    await project();
    await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Typed']);
    await sandbox.waitForOutput(1, 'tick 1');

    const stream = await openTerminal(1);
    try {
      const saved = await stream.next();
      expect(saved.event).toBe('output');
      expect(saved.data).toContain('fake agent started session');
      const { port, token } = runFile();
      const typed = await fetch(`http://127.0.0.1:${port}/threads/1/terminal/input`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'secret words' }),
      });
      expect(typed.status).toBe(200);
      let live = '';
      while (!live.includes('fake agent got "secret words"')) {
        const next = await stream.next();
        if (next.event === 'output') live += next.data as string;
      }
      const resized = await fetch(`http://127.0.0.1:${port}/threads/1/terminal/resize`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ cols: 90, rows: 20 }),
      });
      expect(resized.status).toBe(200);
    } finally {
      stream.close();
    }

    const { port } = runFile();
    expect((await fetch(`http://127.0.0.1:${port}/threads/1/terminal`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/threads/1/terminal/input`, { method: 'POST', body: '{"data":"x"}' })).status).toBe(401);

    const raw = JSON.stringify(sandbox.logLines());
    for (const secret of ['secret words', 'tick', 'Typed', runFile().token, hostToken()]) expect(raw).not.toContain(secret);
    const events = sandbox.logLines().map((line) => line['event']);
    expect(events).toContain('terminal-host-start');
    expect(events).toContain('terminal-start');
    expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'command', command: 'thread new', result: 'ok' }));
  });
});

function runFile(): { port: number; token: string } {
  return JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8'));
}

function hostToken(): string {
  return JSON.parse(readFileSync(join(sandbox.home, 'terminal-host.json'), 'utf8')).token;
}

type TerminalEvent = { event: string; data: unknown };

async function openTerminal(threadId: number): Promise<{ next(): Promise<TerminalEvent>; close(): void }> {
  const { port, token } = runFile();
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/threads/${threadId}/terminal`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = block.split('\n').find((line) => line.startsWith('event: '))?.slice('event: '.length);
          const data = block.split('\n').find((line) => line.startsWith('data: '))?.slice('data: '.length);
          if (event && data !== undefined) return { event, data: JSON.parse(data) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('The terminal stream ended.');
        buffer += value;
      }
    },
    close: () => abort.abort(),
  };
}

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { killLikeReboot, makeSandbox, type Sandbox } from './harness.ts';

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
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  return realpathSync.native(clone);
}

async function thread(title: string, projectName = 'app'): Promise<string> {
  const started = await sandbox.primum(['thread', 'new', projectName, '--agent', 'fake', '--title', title]);
  expect(started.exitCode).toBe(0);
  const id = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(id, 'fake agent started session');
  return /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '';
}

function stateOf(listed: string, threadId: number): string | undefined {
  return new RegExp(`^${threadId} +\\S+ +\\S+ +(\\S+) `, 'm').exec(listed)?.[1];
}

async function threadState(threadId: number): Promise<string | undefined> {
  return stateOf((await sandbox.primum(['thread', 'list'])).stdout, threadId);
}

function mainCheckoutState(mainCheckout: string): { head: string; status: string; files: string[] } {
  return {
    head: sandbox.git(mainCheckout, ['rev-parse', 'HEAD']).trim(),
    status: sandbox.git(mainCheckout, ['status', '--porcelain']),
    files: readdirSync(mainCheckout, { recursive: true, encoding: 'utf8' })
      .filter((path) => path !== '.git' && !path.startsWith(`.git${'\\'}`) && !path.startsWith('.git/'))
      .sort(),
  };
}

function branches(mainCheckout: string): string[] {
  return sandbox
    .git(mainCheckout, ['branch', '--format=%(refname:short)'])
    .split('\n')
    .filter((name) => name !== '')
    .sort();
}

const archived = (threadId: number, branch: string) =>
  `Archived the Thread ${threadId}: its Agent is stopped and its Thread worktree is removed. The branch ${branch} stays.`;

describe('primum thread archive', () => {
  test('a clean Thread worktree archives at once: the Agent stops, the worktree goes, the branch and the saved output stay', async () => {
    const main = await project();
    const worktree = await thread('Clean work');

    expect(await sandbox.primum(['thread', 'archive', '1'])).toEqual({ stdout: `${archived(1, 'clean-work')}\n`, stderr: '', exitCode: 0 });
    expect(existsSync(worktree)).toBe(false);
    expect(branches(main)).toEqual(['clean-work', 'main']);
    expect(sandbox.git(main, ['worktree', 'list', '--porcelain'])).not.toContain('clean-work');
    expect(await threadState(1)).toBe('archived');
    expect(sandbox.terminalOutput(1)).toContain('fake agent started session');

    const resumed = await sandbox.primum(['thread', 'resume', '1']);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.stderr).toContain('The Thread 1 is archived; it is read-only.');
  });

  test('with uncommitted changes and no answer it refuses and says what would be lost', async () => {
    await project();
    const worktree = await thread('Dirty work');
    writeFileSync(join(worktree, 'notes.txt'), 'draft');

    const asked = await sandbox.primum(['thread', 'archive', '1']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stdout).toBe('');
    expect(asked.stderr).toContain('its Thread worktree has uncommitted changes, so this step asks first.');
    expect(asked.stderr).toContain('With --discard it loses: 1 changed file: notes.txt.');
    for (const answer of ['--commit <message>', '--discard', '--keep']) expect(asked.stderr).toContain(answer);
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('draft');
    expect(await threadState(1)).toBe('running');
  });

  test('--keep leaves the Thread live and changes nothing; a later archive asks again', async () => {
    await project();
    const worktree = await thread('Keep work');
    writeFileSync(join(worktree, 'notes.txt'), 'draft');

    expect(await sandbox.primum(['thread', 'archive', '1', '--keep'])).toEqual({
      stdout: 'Kept the Thread 1 live with its uncommitted changes; nothing changed. A later archive asks again.\n',
      stderr: '',
      exitCode: 0,
    });
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('draft');
    expect(await threadState(1)).toBe('running');
    expect(sandbox.terminalOutput(1)).toMatch(/tick \d+/);

    const again = await sandbox.primum(['thread', 'archive', '1']);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain('so this step asks first');
  });

  test('--commit commits the changes on the Thread branch, then archives', async () => {
    const main = await project();
    const worktree = await thread('Commit work');
    writeFileSync(join(worktree, 'notes.txt'), 'draft');

    const done = await sandbox.primum(['thread', 'archive', '1', '--commit', 'Save the notes']);
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toMatch(/^Committed 1 file on commit-work \([0-9a-f]+\)\.\n/);
    expect(done.stdout).toContain(archived(1, 'commit-work'));
    expect(done.stdout).not.toContain('Undo');
    expect(existsSync(worktree)).toBe(false);
    expect(sandbox.git(main, ['log', '-1', '--format=%s', 'commit-work']).trim()).toBe('Save the notes');
    expect(sandbox.git(main, ['show', 'commit-work:notes.txt'])).toBe('draft');
    expect(await threadState(1)).toBe('archived');
  });

  test('--commit whose archive then fails says that it committed, and keeps the Undo of the commit', async () => {
    const main = await project();
    const worktree = await thread('Late file');
    // A new file right after the commit, as an Agent that still writes would leave one.
    writeFileSync(join(main, '.git', 'hooks', 'post-commit'), '#!/bin/sh\necho late > late.txt\n', { mode: 0o755 });
    writeFileSync(join(worktree, 'notes.txt'), 'draft');

    const failed = await sandbox.primum(['thread', 'archive', '1', '--commit', 'Save the notes']);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toMatch(/^Committed 1 file on late-file \([0-9a-f]+\)\.\n/);
    expect(failed.stderr).toContain('git did not remove the Thread worktree of the Thread 1');
    expect(sandbox.git(main, ['log', '-1', '--format=%s', 'late-file']).trim()).toBe('Save the notes');

    const undo = /^Undo: primum undo (\d+)$/m.exec(failed.stderr)?.[1];
    expect(undo).toBeDefined();
    expect((await sandbox.primum(['undo', undo ?? ''])).exitCode).toBe(0);
    expect(sandbox.git(main, ['log', '-1', '--format=%s', 'late-file']).trim()).toBe('first');
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('draft');
  });

  test('--discard discards the changes, then archives', async () => {
    const main = await project();
    const worktree = await thread('Discard work');
    writeFileSync(join(worktree, 'notes.txt'), 'draft');
    const head = sandbox.git(main, ['rev-parse', 'discard-work']).trim();

    const done = await sandbox.primum(['thread', 'archive', '1', '--discard']);
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toContain(archived(1, 'discard-work'));
    expect(existsSync(worktree)).toBe(false);
    expect(sandbox.git(main, ['rev-parse', 'discard-work']).trim()).toBe(head);
    expect(await threadState(1)).toBe('archived');
  });

  test('one answer at most', async () => {
    await project();
    await thread('Two answers');
    const both = await sandbox.primum(['thread', 'archive', '1', '--discard', '--keep']);
    expect(both.exitCode).toBe(2);
    expect(both.stderr).toContain('Give one answer at most');
  });

  test('a nested worktree under an ignored folder makes it refuse, even with --discard, and nothing is removed', async () => {
    await project();
    const worktree = await thread('Nested work');
    writeFileSync(join(worktree, '.gitignore'), '.agent-work/\n');
    sandbox.git(worktree, ['add', '.gitignore']);
    sandbox.git(worktree, ['commit', '-q', '-m', 'Ignore .agent-work']);
    mkdirSync(join(worktree, '.agent-work', 'worktrees'), { recursive: true });
    const inner = join(worktree, '.agent-work', 'worktrees', 'inner');
    sandbox.git(worktree, ['worktree', 'add', '-q', '-b', 'inner', inner]);
    writeFileSync(join(inner, 'inner-work.txt'), 'work');

    for (const args of [[], ['--discard']]) {
      const refused = await sandbox.primum(['thread', 'archive', '1', ...args]);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain('The Thread worktree of the Thread 1 holds a nested worktree or repo: .agent-work/worktrees/inner/');
    }
    expect(readFileSync(join(inner, 'inner-work.txt'), 'utf8')).toBe('work');
    expect(await threadState(1)).toBe('running');

    sandbox.git(worktree, ['worktree', 'remove', '--force', inner]);
    sandbox.git(worktree, ['init', '-q', join(worktree, '.agent-work', 'scratch-repo')]);
    const repo = await sandbox.primum(['thread', 'archive', '1']);
    expect(repo.exitCode).toBe(1);
    expect(repo.stderr).toContain('.agent-work/scratch-repo/');
    expect(existsSync(join(worktree, '.agent-work', 'scratch-repo', '.git'))).toBe(true);
  });
});

describe('primum project remove', () => {
  test('without Live threads it removes the record, history and saved output at once, and leaves the Main checkout alone', async () => {
    const main = await project();
    const before = mainCheckoutState(main);
    const worktree = await thread('Old work');
    expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);
    expect(sandbox.terminalOutput(1)).not.toBe('');

    expect(await sandbox.primum(['project', 'remove', 'app'])).toEqual({
      stdout: ['Removed the Project app: 1 Thread with their history and saved output.', `The Main checkout (${main}) and its branches stay.`, ''].join('\n'),
      stderr: '',
      exitCode: 0,
    });
    expect((await sandbox.primum(['project', 'list'])).stdout).not.toContain('app');
    expect((await sandbox.primum(['thread', 'list'])).stdout).not.toMatch(/^1 /m);
    expect(sandbox.terminalOutput(1)).toBe('');
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(join(realpathSync.native(sandbox.home), 'worktrees', 'app'))).toBe(false);
    expect(mainCheckoutState(main)).toEqual(before);
    expect(branches(main)).toEqual(['main', 'old-work']);
  });

  test('with Live threads it asks first and lists them; a dirty one asks for --discard; then it stops, removes and keeps the branches', async () => {
    const main = await project();
    const before = mainCheckoutState(main);
    const clean = await thread('Clean one');
    const dirty = await thread('Dirty one');
    writeFileSync(join(dirty, 'notes.txt'), 'draft');

    const asked = await sandbox.primum(['project', 'remove', 'app']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('it has 2 Live threads, so this asks first.');
    expect(asked.stderr).toContain('2 Live threads: 1 (Clean one), 2 (Dirty one).');
    expect(asked.stderr).toContain('The Thread 2 has 1 uncommitted change: notes.txt');
    expect(asked.stderr).toContain('Run it again with --yes --discard to go on.');

    const yesOnly = await sandbox.primum(['project', 'remove', 'app', '--yes']);
    expect(yesOnly.exitCode).toBe(1);
    expect(yesOnly.stderr).toContain('a Thread worktree has uncommitted changes, so this asks first.');
    expect(readFileSync(join(dirty, 'notes.txt'), 'utf8')).toBe('draft');
    expect(await threadState(1)).toBe('running');
    expect(await threadState(2)).toBe('running');

    const removed = await sandbox.primum(['project', 'remove', 'app', '--yes', '--discard']);
    expect(removed).toEqual({
      stdout: [
        'Removed the Project app: 2 Threads with their history and saved output.',
        'Archived first: the Thread 1, the Thread 2.',
        `The Main checkout (${main}) and its branches stay.`,
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    });
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(dirty)).toBe(false);
    expect(existsSync(join(realpathSync.native(sandbox.home), 'worktrees', 'app'))).toBe(false);
    expect(sandbox.git(main, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    expect(branches(main)).toEqual(['clean-one', 'dirty-one', 'main']);
    expect(mainCheckoutState(main)).toEqual(before);
    expect((await sandbox.primum(['thread', 'list'])).stdout).not.toMatch(/^[12] /m);
  });

  test('a clean Live thread needs only --yes', async () => {
    const main = await project();
    const before = mainCheckoutState(main);
    await thread('Clean one');
    const asked = await sandbox.primum(['project', 'remove', 'app']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('Run it again with --yes to go on.');
    expect((await sandbox.primum(['project', 'remove', 'app', '--yes'])).exitCode).toBe(0);
    expect(mainCheckoutState(main)).toEqual(before);
  });
});

describe('a restart', () => {
  test('marks a Thread that was Working; a Finished or stopped one stays as it was; Resume brings the session back below its saved output', async () => {
    await project();
    await thread('Working one');
    await thread('Finished one');
    await thread('Stopped one');
    await sandbox.type(1, 'work\r');
    await sandbox.waitForStatus(1, 'working');
    await sandbox.type(2, 'work\r');
    await sandbox.waitForStatus(2, 'working');
    await sandbox.type(2, 'finish\r');
    await sandbox.waitForStatus(2, 'finished');
    await sandbox.type(3, 'work\r');
    await sandbox.waitForStatus(3, 'working');
    expect((await sandbox.primum(['thread', 'stop', '3'])).exitCode).toBe(0);
    const stoppedStatus = await sandbox.status(3);
    const savedBefore = sandbox.terminalOutput(1);

    await killLikeReboot(sandbox, [1, 2]);
    await sandbox.startServer();

    expect(await sandbox.status(1)).toBe('needs-me');
    expect(await sandbox.status(2)).toBe('finished');
    expect(await sandbox.status(3)).toBe(stoppedStatus);
    expect(await threadState(1)).toBe('exited');
    const { waits } = (await snapshot()) as { waits: { threadId: number; card: unknown }[] };
    expect(waits.map((wait) => ({ threadId: wait.threadId, card: wait.card }))).toEqual([
      { threadId: 1, card: { kind: 'error', reason: 'The Agent was interrupted by a restart.', text: '', exited: true, restart: true } },
    ]);
    const interrupted = sandbox.logLines().filter((line) => line['event'] === 'thread-interrupted');
    expect(interrupted.map((line) => line['thread'])).toEqual([1]);

    expect(await sandbox.primum(['thread', 'resume', '1'])).toEqual({ stdout: 'Resumed the Thread 1 with Fake agent.\n', stderr: '', exitCode: 0 });
    const after = await sandbox.waitForOutput(1, 'fake agent resumed session');
    expect(after.startsWith(savedBefore)).toBe(true);
    expect(after.indexOf('fake agent started session')).toBeLessThan(after.indexOf('fake agent resumed session'));
    expect(await sandbox.status(1)).toBe('-');
    expect(((await snapshot()) as { waits: unknown[] }).waits).toEqual([]);
  });
});

function runFile(name: string): { port: number; token: string; pid: number } {
  return JSON.parse(readFileSync(join(sandbox.home, name), 'utf8')) as { port: number; token: string; pid: number };
}

async function snapshot(): Promise<unknown> {
  const { port, token } = runFile('run.json');
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      const data = end < 0 ? undefined : /^data: (.*)$/m.exec(buffer.slice(0, end))?.[1];
      if (data !== undefined) return JSON.parse(data);
      const { value, done } = await reader.read();
      if (done) throw new Error('The event stream ended.');
      buffer += value;
    }
  } finally {
    abort.abort();
  }
}

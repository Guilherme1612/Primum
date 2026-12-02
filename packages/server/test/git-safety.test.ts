import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentModule } from '../src/agent-module.ts';
import { agentEnv } from '../src/launch.ts';
import { makeSandbox, stopProcess, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function project(env: NodeJS.ProcessEnv = {}): Promise<string> {
  await sandbox.startServer(env);
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  return realpathSync.native(clone);
}

async function thread(title: string, projectName = 'app'): Promise<{ id: number; worktree: string }> {
  const started = await sandbox.primum(['thread', 'new', projectName, '--agent', 'fake', '--title', title]);
  expect(started.exitCode).toBe(0);
  const id = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(id, 'fake agent started session');
  return { id, worktree: /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '' };
}

async function stateOf(threadId: number): Promise<string | undefined> {
  const listed = (await sandbox.primum(['thread', 'list'])).stdout;
  return new RegExp(`^${threadId} +\\S+ +\\S+ +(\\S+) `, 'm').exec(listed)?.[1];
}

function commitIn(worktree: string, message: string): void {
  sandbox.git(worktree, ['add', '-A']);
  sandbox.git(worktree, ['commit', '-q', '-m', message]);
}

const filesOn = (main: string, branch: string) => sandbox.git(main, ['ls-tree', '-r', '--name-only', branch]);
const registered = (main: string) =>
  sandbox
    .git(main, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '));

describe('a commit lands only on the Thread branch', () => {
  test('archive --commit on a detached HEAD refuses and leaves the work', async () => {
    const main = await project();
    const { worktree } = await thread('Detach');
    sandbox.git(worktree, ['checkout', '-q', '--detach']);
    writeFileSync(join(worktree, 'work.txt'), 'important work');

    const done = await sandbox.primum(['thread', 'archive', '1', '--commit', 'Save work']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('is not on its branch detach');
    expect(readFileSync(join(worktree, 'work.txt'), 'utf8')).toBe('important work');
    expect(sandbox.git(main, ['rev-list', '--count', 'detach']).trim()).toBe('1');
    expect(await stateOf(1)).toBe('running');
  });

  test('commit after the Agent switched to another branch refuses', async () => {
    const main = await project();
    const { worktree } = await thread('Switch');
    sandbox.git(worktree, ['switch', '-q', '-c', 'other']);
    writeFileSync(join(worktree, 'work.txt'), 'x');

    const done = await sandbox.primum(['commit', '1', '--message', 'Save']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('is not on its branch switch');
    expect(filesOn(main, 'other')).not.toContain('work.txt');
    expect(filesOn(main, 'switch')).not.toContain('work.txt');
  });
});

describe('archive keeps every nested repo', () => {
  test('a repo ten folders deep in an ignored folder, and one inside node_modules, make it refuse', async () => {
    await project();
    const { worktree } = await thread('Nested');
    writeFileSync(join(worktree, '.gitignore'), 'build/\nnode_modules/\n');
    commitIn(worktree, 'ignore');
    const deep = join(worktree, 'build', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i');
    const library = join(worktree, 'node_modules', 'mylib');
    for (const repo of [deep, library]) {
      mkdirSync(repo, { recursive: true });
      sandbox.git(repo, ['init', '-q']);
      writeFileSync(join(repo, 'precious.txt'), 'unpushed work');
      commitIn(repo, 'x');
    }

    const done = await sandbox.primum(['thread', 'archive', '1']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('build/a/b/c/d/e/f/g/h/i/');
    expect(done.stderr).toContain('node_modules/mylib/');
    expect(existsSync(join(deep, 'precious.txt'))).toBe(true);
    expect(existsSync(join(library, 'precious.txt'))).toBe(true);
    expect(await stateOf(1)).toBe('running');
  });
});

describe('a link that points outside the Thread worktree', () => {
  async function outsideFolder(): Promise<string> {
    const outside = join(sandbox.repos, 'outside');
    mkdirSync(outside);
    return outside;
  }

  test('discard refuses a tracked folder that became a junction, and leaves the outside file', async () => {
    await project();
    const { worktree } = await thread('Junction');
    const outside = await outsideFolder();
    mkdirSync(join(worktree, 'data'));
    writeFileSync(join(worktree, 'data', 'x.txt'), 'tracked content');
    commitIn(worktree, 'data');
    writeFileSync(join(outside, 'x.txt'), 'OUTSIDE PRECIOUS');
    rmSync(join(worktree, 'data'), { recursive: true });
    symlinkSync(outside, join(worktree, 'data'), 'junction');

    const done = await sandbox.primum(['discard', '1', '--yes']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('data');
    expect(done.stderr).toContain('points outside');
    expect(readFileSync(join(outside, 'x.txt'), 'utf8')).toBe('OUTSIDE PRECIOUS');
  });

  test('commit refuses an untracked junction and stages nothing from outside', async () => {
    const main = await project();
    const { worktree } = await thread('Junction');
    const outside = await outsideFolder();
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE SECRET');
    symlinkSync(outside, join(worktree, 'link'), 'junction');

    const done = await sandbox.primum(['commit', '1', '--message', 'link']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('link');
    expect(done.stderr).toContain('points outside');
    expect(filesOn(main, 'junction')).not.toContain('secret.txt');
  });

  test('archive refuses an ignored junction, and the Thread stays live', async () => {
    await project();
    const { worktree } = await thread('Junction');
    const outside = await outsideFolder();
    writeFileSync(join(outside, 'keep.txt'), 'outside data');
    writeFileSync(join(worktree, '.gitignore'), 'link\n');
    commitIn(worktree, 'ignore');
    symlinkSync(outside, join(worktree, 'link'), 'junction');

    const done = await sandbox.primum(['thread', 'archive', '1']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('link');
    expect(done.stderr).toContain('points outside');
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside data');
    expect(existsSync(worktree)).toBe(true);
    expect(await stateOf(1)).toBe('running');
  });
});

describe('archive and remove touch only what is the Thread', () => {
  test('archiving a Thread whose folder is gone keeps the registration of a worktree on an unplugged drive', async () => {
    const main = await project();
    const { worktree } = await thread('Gone');
    const mine = join(sandbox.repos, 'drive', 'my-worktree');
    sandbox.git(main, ['worktree', 'add', '-q', '--no-track', '-b', 'mine', mine]);
    writeFileSync(join(mine, 'uncommitted.txt'), 'my work');
    sandbox.git(mine, ['add', 'uncommitted.txt']);
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    rmSync(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    const away = join(sandbox.repos, 'drive-away');
    renameSync(join(sandbox.repos, 'drive'), away);

    const done = await sandbox.primum(['thread', 'archive', '1']);
    renameSync(away, join(sandbox.repos, 'drive'));
    expect(done.exitCode).toBe(0);
    expect(registered(main).some((line) => line.endsWith('/gone'))).toBe(false);
    expect(sandbox.git(mine, ['status', '--short'])).toContain('uncommitted.txt');
  });

  test('project remove checks every Thread, a locked worktree too, before it changes anything', async () => {
    const main = await project();
    const one = await thread('One');
    const two = await thread('Two');
    writeFileSync(join(one.worktree, 'work.txt'), 'thread one work');
    sandbox.git(main, ['worktree', 'lock', two.worktree]);

    const done = await sandbox.primum(['project', 'remove', 'app', '--yes', '--discard']);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('locked');
    expect(readFileSync(join(one.worktree, 'work.txt'), 'utf8')).toBe('thread one work');
    expect(await stateOf(1)).toBe('running');
    expect(await stateOf(2)).toBe('running');
    expect((await sandbox.primum(['project', 'list'])).stdout).toContain('app');
  });

  test('with the Main checkout deleted, archive and project remove work and leave the Thread worktree folders', async () => {
    const main = await project();
    const one = await thread('One');
    const two = await thread('Two');
    rmSync(main, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

    const archived = await sandbox.primum(['thread', 'archive', '1']);
    expect(archived.exitCode).toBe(0);
    expect(archived.stdout).toContain(one.worktree);
    expect(await stateOf(1)).toBe('archived');
    expect(existsSync(join(one.worktree, '.git'))).toBe(true);

    const removed = await sandbox.primum(['project', 'remove', 'app', '--yes']);
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout).toContain(two.worktree);
    expect(existsSync(join(two.worktree, '.git'))).toBe(true);
    expect((await sandbox.primum(['project', 'list'])).stdout).not.toContain('app');
  });

  test('archive from a shell inside the Thread worktree refuses and changes nothing', async () => {
    const main = await project();
    const { worktree } = await thread('Inside');

    const done = await sandbox.primum(['thread', 'archive'], worktree);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain('inside the Thread worktree');
    expect(registered(main).some((line) => line.endsWith('/inside'))).toBe(true);
    expect(existsSync(join(worktree, '.git'))).toBe(true);
    expect(await stateOf(1)).toBe('running');

    expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);
    expect(existsSync(worktree)).toBe(false);
  });

  test('a retry finishes an archive that git left half done', async () => {
    const main = await project();
    const { worktree } = await thread('Half');
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    // A shell that sits in the Thread worktree holds its folder: git unregisters it and
    // deletes every file, but not the folder.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: worktree, stdio: 'ignore', windowsHide: true });
    try {
      try {
        sandbox.git(main, ['worktree', 'remove', worktree]);
      } catch {
        // git says it could not delete the folder.
      }
    } finally {
      await stopProcess(holder);
    }
    expect(registered(main).some((line) => line.endsWith('/half'))).toBe(false);
    expect(existsSync(worktree)).toBe(true);

    const done = await sandbox.primum(['thread', 'archive', '1']);
    expect(done.exitCode).toBe(0);
    expect(existsSync(worktree)).toBe(false);
    expect(await stateOf(1)).toBe('archived');
  });
});

describe('an inherited GIT_DIR', () => {
  test('does not send a commit to the Main checkout', async () => {
    const main = realpathSync.native(sandbox.clone('app'));
    const mainHead = sandbox.git(main, ['rev-parse', 'HEAD']).trim();
    const mainIndex = readFileSync(join(main, '.git', 'index'));
    await sandbox.startServer({ GIT_DIR: join(main, '.git') });
    expect((await sandbox.primum(['project', 'add', main])).exitCode).toBe(0);
    const { worktree } = await thread('One');
    writeFileSync(join(worktree, 'agent.txt'), 'agent work\n');

    expect((await sandbox.primum(['commit', '1', '--message', 'agent commit'])).exitCode).toBe(0);
    expect(sandbox.git(main, ['rev-parse', 'HEAD']).trim()).toBe(mainHead);
    expect(readFileSync(join(main, '.git', 'index'))).toEqual(mainIndex);
    expect(filesOn(main, 'one')).toContain('agent.txt');
  });

  test('does not reach the Agent terminal', () => {
    const before = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = 'C:\\somewhere\\.git';
    try {
      const env = agentEnv({ env: {} } as unknown as AgentModule, 'C:\\bin');
      expect(Object.keys(env).filter((key) => key.toUpperCase() === 'GIT_DIR')).toEqual([]);
    } finally {
      if (before === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = before;
    }
  });
});

describe('commit --push', () => {
  test('asks first when the Project asks before outward steps, before it commits', async () => {
    const main = await project();
    const { worktree } = await thread('Push work');
    expect((await sandbox.primum(['project', 'set', 'app', '--ask-outward', 'on'])).exitCode).toBe(0);
    writeFileSync(join(worktree, 'a.txt'), 'a\n');
    const before = sandbox.git(main, ['rev-parse', 'push-work']).trim();

    const asked = await sandbox.primum(['commit', '1', '--message', 'A', '--push']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('Push push-work to origin: this step asks first.');
    expect(sandbox.git(main, ['rev-parse', 'push-work']).trim()).toBe(before);
    expect(sandbox.git(join(sandbox.repos, 'remote.git'), ['branch', '--list', 'push-work'])).toBe('');

    expect((await sandbox.primum(['commit', '1', '--message', 'A', '--push', '--yes'])).exitCode).toBe(0);
    expect(sandbox.git(join(sandbox.repos, 'remote.git'), ['rev-parse', 'push-work']).trim()).toBe(sandbox.git(main, ['rev-parse', 'push-work']).trim());
  });
});

describe('thread new', () => {
  test('works on a branch named as a Windows device', async () => {
    await sandbox.startServer();
    sandbox.clone('first');
    // With reftable, git keeps a branch such as `nul` that a file of its own could not hold.
    const clone = join(sandbox.repos, 'app');
    sandbox.git(sandbox.repos, ['clone', '-q', '--ref-format=reftable', join(sandbox.repos, 'remote.git'), clone]);
    expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
    for (const branch of ['nul', 'aux.txt']) {
      const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'x', '--branch', branch]);
      expect({ exitCode: started.exitCode, stderr: started.stderr }).toEqual({ exitCode: 0, stderr: '' });
      const worktree = /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '';
      expect(basename(worktree)).not.toMatch(/^(nul|aux)(\.|$)/i);
      expect(existsSync(join(worktree, '.git'))).toBe(true);
    }
  });

  test('deletes the branch it made when git worktree add fails', async () => {
    const main = await project();
    // A worktree git still lists at the folder Primum picks, though the folder is gone.
    const stale = join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'stale');
    sandbox.git(main, ['worktree', 'add', '-q', '--detach', stale]);
    rmSync(stale, { recursive: true, force: true });

    const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Stale']);
    expect(started.exitCode).not.toBe(0);
    expect(sandbox.git(main, ['branch', '--list', 'stale'])).toBe('');
  });
});

describe('a folder whose name starts with two dots', () => {
  test('inside the Thread worktree is inside it', async () => {
    await project();
    const { worktree } = await thread('One');
    const sub = join(worktree, '..cache', 'x');
    mkdirSync(sub, { recursive: true });

    const stopped = await sandbox.primum(['thread', 'stop'], sub);
    expect(stopped).toEqual({ stdout: 'Stopped the Agent of the Thread 1.\n', stderr: '', exitCode: 0 });
  });
});

describe('a Stop on error while the Agent still runs', () => {
  test('resume stops that Agent and resumes its session', async () => {
    await project();
    await thread('Errs');
    await sandbox.type(1, 'osc error\r');
    await sandbox.waitForStatus(1, 'needs-me');

    const resumed = await sandbox.primum(['thread', 'resume', '1']);
    expect(resumed.exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent resumed session');
    expect(await sandbox.status(1)).toBe('-');
  });
});

import { mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Ran, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

async function project(): Promise<string> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  return realpathSync.native(clone);
}

async function thread(): Promise<string> {
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Git work']);
  expect(started.exitCode).toBe(0);
  return join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'git-work');
}

const remote = () => join(sandbox.repos, 'remote.git');
const head = (cwd: string, ref = 'HEAD') => sandbox.git(cwd, ['rev-parse', ref]).trim();
const remoteHead = (branch: string) => sandbox.git(remote(), ['rev-parse', `refs/heads/${branch}`]).trim();
const isAncestor = (cwd: string, older: string, newer: string) => {
  try {
    sandbox.git(cwd, ['merge-base', '--is-ancestor', older, newer]);
    return true;
  } catch {
    return false;
  }
};

function undoId(ran: Ran): string {
  const id = /Undo: primum undo (\d+)/.exec(ran.stdout)?.[1];
  if (id === undefined) throw new Error(`No Undo line in:\n${ran.stdout}${ran.stderr}`);
  return id;
}

function commitFile(worktree: string, name: string, text: string, message: string): string {
  writeFileSync(join(worktree, name), text);
  sandbox.git(worktree, ['add', name]);
  sandbox.git(worktree, ['commit', '-q', '-m', message]);
  return head(worktree);
}

function moveRemoteMain(): string {
  const other = sandbox.clone('other');
  const sha = commitFile(other, 'other.txt', 'other\n', 'Other work on main');
  sandbox.git(other, ['push', '-q', 'origin', 'main']);
  return sha;
}

describe('primum branch', () => {
  test('creates, renames and deletes a branch, and Undo takes the last step back', async () => {
    const main = await project();

    const created = await sandbox.primum(['branch', 'create', 'app', 'spike']);
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain('Created the branch spike from origin/main');
    expect(head(main, 'refs/heads/spike')).toBe(head(main, 'origin/main'));

    const renamed = await sandbox.primum(['branch', 'rename', 'app', 'spike', 'spike-2']);
    expect(renamed.exitCode).toBe(0);
    expect(sandbox.git(main, ['branch', '--list', 'spike', 'spike-2']).trim()).toBe('spike-2');

    const deleted = await sandbox.primum(['branch', 'delete', 'app', 'spike-2']);
    expect(deleted.exitCode).toBe(0);
    expect(sandbox.git(main, ['branch', '--list', 'spike-2']).trim()).toBe('');

    expect((await sandbox.primum(['undo', undoId(renamed)])).exitCode).toBe(1);
    const undone = await sandbox.primum(['undo', undoId(deleted)]);
    expect(undone.exitCode).toBe(0);
    expect(sandbox.git(main, ['branch', '--list', 'spike-2']).trim()).toBe('spike-2');
    expect((await sandbox.primum(['undo', undoId(deleted)])).exitCode).toBe(1);

    expect((await sandbox.primum(['branch', 'delete', 'app', 'main'])).stderr).toContain('is the default branch');
    expect((await sandbox.primum(['branch', 'create', 'app', '--bad'])).exitCode).not.toBe(0);
  });

  test('asks before it deletes a branch with commits on no other branch', async () => {
    const main = await project();
    sandbox.git(main, ['switch', '-q', '-c', 'solo']);
    sandbox.git(main, ['commit', '-q', '--allow-empty', '-m', 'Only here']);
    sandbox.git(main, ['switch', '-q', 'main']);

    const asked = await sandbox.primum(['branch', 'delete', 'app', 'solo']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('this step asks first');
    expect(asked.stderr).toContain('It loses: 1 commit on no other branch');
    expect(asked.stderr).toContain('Run it again with --yes');
    expect(sandbox.git(main, ['branch', '--list', 'solo']).trim()).toBe('solo');

    expect((await sandbox.primum(['branch', 'delete', 'app', 'solo', '--yes'])).exitCode).toBe(0);
    expect(sandbox.git(main, ['branch', '--list', 'solo']).trim()).toBe('');
  });

  test('a rename of a Thread branch moves the Thread with it', async () => {
    await project();
    await thread();
    expect((await sandbox.primum(['branch', 'rename', 'app', 'git-work', 'login'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 .* login +Git work$/m);
    expect((await sandbox.primum(['branch', 'delete', 'app', 'login'])).stderr).toContain('Archive its Thread first');
  });
});

describe('primum commit', () => {
  test('stages every change but a nested worktree, lists it as skipped, and Undo brings the changes back', async () => {
    await project();
    const worktree = await thread();
    const before = head(worktree);
    sandbox.git(worktree, ['worktree', 'add', '-q', '-b', 'agent-1', join('nested', 'agent-1')]);
    writeFileSync(join(worktree, 'a.txt'), 'a\n');
    mkdirSync(join(worktree, 'docs'));
    writeFileSync(join(worktree, 'docs', 'b.txt'), 'b\n');

    const message = 'Subject that stays out of the log 7781';
    const committed = await sandbox.primum(['commit', '1', '--message', message]);
    expect(committed.stderr).toBe('');
    expect(committed.exitCode).toBe(0);
    expect(committed.stdout).toContain('Committed 2 files on git-work');
    expect(committed.stdout).toContain('Skipped (a nested worktree or repo is never staged): nested/agent-1/');
    expect(sandbox.git(worktree, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n').sort()).toEqual(['', 'a.txt', 'docs/b.txt']);
    expect(sandbox.git(worktree, ['status', '--porcelain']).trim()).toBe('?? nested/');
    expect(sandbox.git(worktree, ['log', '-1', '--format=%s']).trim()).toBe(message);

    expect((await sandbox.primum(['commit', '1', '--message', 'again'])).stderr).toContain('has no changes to commit');

    const undone = await sandbox.primum(['undo', undoId(committed)]);
    expect(undone.exitCode).toBe(0);
    expect(head(worktree)).toBe(before);
    expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('a\n');
    expect(sandbox.git(worktree, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).sort()).toEqual([
      '?? a.txt',
      '?? docs/b.txt',
      '?? nested/agent-1/',
    ]);

    const log = JSON.stringify(sandbox.logLines());
    expect(log).not.toContain('7781');
    expect(log).toContain('"command":"commit"');
  });
});

describe('primum push and merge-base', () => {
  test('push sends the branch to the remote, and asks first once the Project asks before outward steps', async () => {
    await project();
    const worktree = await thread();
    const first = commitFile(worktree, 'a.txt', 'a\n', 'First');

    const pushed = await sandbox.primum(['push', '1']);
    expect(pushed.exitCode).toBe(0);
    expect(pushed.stdout).toContain('Pushed git-work to origin.');
    expect(remoteHead('git-work')).toBe(first);

    expect((await sandbox.primum(['project', 'set', 'app', '--ask-outward', 'on'])).exitCode).toBe(0);
    const second = commitFile(worktree, 'b.txt', 'b\n', 'Second');
    const asked = await sandbox.primum(['push', '1']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('Push git-work to origin: this step asks first.');
    expect(remoteHead('git-work')).toBe(first);
    expect((await sandbox.primum(['push', '1', '--yes'])).exitCode).toBe(0);
    expect(remoteHead('git-work')).toBe(second);
  });

  test('commit --push commits, then pushes', async () => {
    await project();
    const worktree = await thread();
    writeFileSync(join(worktree, 'a.txt'), 'a\n');
    const ran = await sandbox.primum(['commit', '1', '--message', 'Ship it', '--push']);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain('Pushed git-work to origin.');
    expect(ran.stdout).not.toContain('Undo:');
    expect(remoteHead('git-work')).toBe(head(worktree));
  });

  test('merge-base fetches the Base branch and merges it in', async () => {
    await project();
    const worktree = await thread();
    commitFile(worktree, 'a.txt', 'a\n', 'Mine');
    const before = head(worktree);
    const onMain = moveRemoteMain();

    const merged = await sandbox.primum(['merge-base', '1']);
    expect(merged.stderr).toBe('');
    expect(merged.stdout).toContain('Merged origin/main into git-work: 1 new commit.');
    expect(isAncestor(worktree, onMain, 'HEAD')).toBe(true);
    expect(isAncestor(worktree, before, 'HEAD')).toBe(true);
    expect((await sandbox.primum(['merge-base', '1'])).stdout).toContain('already has every commit of origin/main');

    expect((await sandbox.primum(['undo', undoId(merged)])).exitCode).toBe(0);
    expect(head(worktree)).toBe(before);
  });
});

describe('primum rebase', () => {
  test('a pushed branch asks first, then ends with git push --force-with-lease', async () => {
    await project();
    const worktree = await thread();
    const mine = commitFile(worktree, 'a.txt', 'a\n', 'Mine');
    expect((await sandbox.primum(['push', '1'])).exitCode).toBe(0);
    const onMain = moveRemoteMain();

    const asked = await sandbox.primum(['rebase', '1']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('this step asks first');
    expect(asked.stderr).toContain(`git push --force-with-lease=refs/heads/git-work:${mine.slice(0, 7)} origin git-work`);
    expect(remoteHead('git-work')).toBe(mine);

    const rebased = await sandbox.primum(['rebase', '1', '--yes']);
    expect(rebased.stderr).toBe('');
    expect(rebased.stdout).toContain('Rebased git-work onto origin/main.\nPushed it to origin with --force-with-lease.');
    expect(remoteHead('git-work')).toBe(head(worktree));
    expect(isAncestor(remote(), onMain, 'refs/heads/git-work')).toBe(true);
    expect(isAncestor(remote(), mine, 'refs/heads/git-work')).toBe(false);
  });

  test('the lease stops the push when the remote branch moved since the last fetch', async () => {
    await project();
    const worktree = await thread();
    commitFile(worktree, 'a.txt', 'a\n', 'Mine');
    expect((await sandbox.primum(['push', '1'])).exitCode).toBe(0);
    moveRemoteMain();
    const other = sandbox.clone('third');
    sandbox.git(other, ['switch', '-q', 'git-work']);
    const theirs = commitFile(other, 'c.txt', 'c\n', 'Theirs');
    sandbox.git(other, ['push', '-q', 'origin', 'git-work']);

    const rebased = await sandbox.primum(['rebase', '1', '--yes']);
    expect(rebased.exitCode).toBe(1);
    expect(rebased.stderr).toContain('The push with --force-with-lease failed');
    expect(remoteHead('git-work')).toBe(theirs);
  });

  test('a branch with nothing pushed rebases with no question', async () => {
    await project();
    const worktree = await thread();
    commitFile(worktree, 'a.txt', 'a\n', 'Mine');
    const onMain = moveRemoteMain();
    const rebased = await sandbox.primum(['rebase', '1']);
    expect(rebased.exitCode).toBe(0);
    expect(isAncestor(worktree, onMain, 'HEAD')).toBe(true);
    expect(rebased.stdout).toMatch(/Undo: primum undo \d+/);
  });
});

describe('primum revert and discard', () => {
  test('revert undoes a commit of the Thread with a new commit', async () => {
    await project();
    const worktree = await thread();
    const added = commitFile(worktree, 'a.txt', 'a\n', 'Add a');
    const reverted = await sandbox.primum(['revert', added.slice(0, 7), '1']);
    expect(reverted.stderr).toBe('');
    expect(reverted.stdout).toContain(`Reverted ${added.slice(0, 7)} on git-work`);
    expect(existsSync(join(worktree, 'a.txt'))).toBe(false);
    expect(sandbox.git(worktree, ['rev-list', '--count', `${added}..HEAD`]).trim()).toBe('1');

    const baseCommit = head(worktree, 'origin/main');
    expect((await sandbox.primum(['revert', baseCommit, '1'])).stderr).toContain('is on the Base branch main');
  });

  test('discard refuses without the confirmation, then discards and leaves a nested worktree', async () => {
    await project();
    const worktree = await thread();
    commitFile(worktree, 'a.txt', 'a\n', 'Add a');
    sandbox.git(worktree, ['worktree', 'add', '-q', '-b', 'agent-1', join('nested', 'agent-1')]);
    writeFileSync(join(worktree, 'a.txt'), 'changed\n');
    writeFileSync(join(worktree, 'new.txt'), 'new\n');

    const refused = await sandbox.primum(['discard', '1']);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('this step asks first');
    expect(refused.stderr).toContain('It loses: 2 changed files: a.txt, new.txt. Git cannot bring them back.');
    expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('changed\n');

    const discarded = await sandbox.primum(['discard', '1', '--yes']);
    expect(discarded.exitCode).toBe(0);
    expect(readFileSync(join(worktree, 'a.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(join(worktree, 'new.txt'))).toBe(false);
    expect(existsSync(join(worktree, 'nested', 'agent-1', '.git'))).toBe(true);
  });
});

import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from '../../../test/harness.ts';

// Claude Code makes its own worktrees under `.claude/worktrees/` of the folder it runs
// in. A commit from the Git page never stages one: `git add -A` would add it as an
// embedded repo.

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

test('primum commit leaves a nested .claude/worktrees/ worktree unstaged and lists it as skipped', async () => {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Git work'])).exitCode).toBe(0);
  const worktree = join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'git-work');
  sandbox.git(worktree, ['worktree', 'add', '-q', '-b', 'agent-1', join('.claude', 'worktrees', 'agent-1')]);
  writeFileSync(join(worktree, 'a.txt'), 'a\n');

  const committed = await sandbox.primum(['commit', '1', '--message', 'Add a']);
  expect(committed.exitCode).toBe(0);
  expect(committed.stdout).toContain('Committed 1 file on git-work');
  expect(committed.stdout).toContain('Skipped (a nested worktree or repo is never staged): .claude/worktrees/agent-1/');
  expect(sandbox.git(worktree, ['ls-tree', '-r', '--name-only', 'HEAD']).trim()).toBe('a.txt');
  expect(sandbox.git(worktree, ['status', '--porcelain', '--untracked-files=all']).trim()).toBe('?? .claude/worktrees/agent-1/');
});

import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from '../../server/test/harness.ts';
import { expect, test, type Primum } from './fixtures.ts';

async function setUp(sandbox: Sandbox): Promise<string> {
  await sandbox.startServer();
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Git work'])).exitCode).toBe(0);
  return join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'git-work');
}

async function openGit(primum: Primum) {
  await primum.page.getByRole('button', { name: 'Git', exact: true }).click();
  return primum.main.getByRole('region', { name: 'git-work', exact: true });
}

function head(sandbox: Sandbox, cwd: string, ref = 'HEAD'): string {
  return sandbox.git(cwd, ['rev-parse', ref]).trim();
}

function remoteHead(sandbox: Sandbox, branch: string): string | null {
  try {
    return sandbox.git(join(sandbox.repos, 'remote.git'), ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).trim();
  } catch {
    return null;
  }
}

function commitFile(sandbox: Sandbox, cwd: string, name: string, message: string): string {
  writeFileSync(join(cwd, name), `${name}\n`);
  sandbox.git(cwd, ['add', name]);
  sandbox.git(cwd, ['commit', '-q', '-m', message]);
  return head(sandbox, cwd);
}

test('a commit from the commit sheet shows an Undo toast, and Undo takes the commit back', async ({ sandbox, launch }) => {
  const worktree = await setUp(sandbox);
  const before = head(sandbox, worktree);
  writeFileSync(join(worktree, 'a.txt'), 'a\n');

  const primum = await launch();
  const lane = await openGit(primum);
  await lane.getByRole('button', { name: 'Commit…' }).click();
  const sheet = primum.page.getByRole('dialog', { name: 'Commit on git-work' });
  await expect(sheet).toContainText('a.txt');
  const thenPush = sheet.getByRole('checkbox', { name: 'Then push to origin' });
  await expect(thenPush).toBeChecked();
  await thenPush.uncheck();
  await sheet.getByRole('textbox', { name: 'Message' }).fill('Add a');
  await sheet.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  const toast = primum.page.getByRole('status', { name: 'Undo' });
  await expect(toast).toContainText('Committed 1 file on git-work');
  expect(head(sandbox, worktree)).not.toBe(before);
  expect(remoteHead(sandbox, 'git-work')).toBeNull();

  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => head(sandbox, worktree)).toBe(before);
  expect(sandbox.git(worktree, ['status', '--porcelain']).trim()).toBe('?? a.txt');
  await expect(toast).toHaveCount(0);
});

test('Discard changes shows the Dialog first, and runs only after the confirmation', async ({ sandbox, launch }) => {
  const worktree = await setUp(sandbox);
  writeFileSync(join(worktree, 'scratch.txt'), 'scratch\n');

  const primum = await launch();
  const lane = await openGit(primum);
  await lane.getByRole('button', { name: 'Discard changes' }).click();
  const dialog = primum.page.getByRole('dialog', { name: /^Discard the uncommitted changes of the Thread 1/ });
  await expect(dialog.getByRole('note', { name: 'What is lost' })).toContainText('1 changed file: scratch.txt');
  await expect(dialog).toContainText('git clean -f -d -- .');
  await expect(primum.page.getByRole('alert')).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(existsSync(join(worktree, 'scratch.txt'))).toBe(true);

  await lane.getByRole('button', { name: 'Discard changes' }).click();
  await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => existsSync(join(worktree, 'scratch.txt'))).toBe(false);
});

test('Push runs with no Dialog while the Project does not ask, and shows the Dialog once it does', async ({ sandbox, launch }) => {
  const worktree = await setUp(sandbox);
  const first = commitFile(sandbox, worktree, 'a.txt', 'First');

  const primum = await launch();
  const lane = await openGit(primum);
  await lane.getByRole('button', { name: 'Push' }).click();
  await expect.poll(() => remoteHead(sandbox, 'git-work')).toBe(first);
  await expect(primum.page.getByRole('dialog')).toHaveCount(0);

  await primum.main.getByRole('button', { name: 'Git rules' }).click();
  const rules = primum.page.getByRole('dialog', { name: 'Git rules' });
  const ask = rules.getByRole('checkbox', { name: /Ask before outward steps/ });
  await expect(ask).not.toBeChecked();
  await ask.click();
  await expect(ask).toBeChecked();
  await rules.getByRole('button', { name: 'Close' }).click();

  const second = commitFile(sandbox, worktree, 'b.txt', 'Second');
  await primum.main.getByRole('button', { name: 'Fetch' }).click();
  await lane.getByRole('button', { name: 'Push' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'Push git-work to origin' });
  await expect(dialog).toContainText('Remote: origin');
  await expect(dialog).toContainText('git push -u origin git-work');
  expect(remoteHead(sandbox, 'git-work')).toBe(first);
  await dialog.getByRole('button', { name: 'Push' }).click();
  await expect.poll(() => remoteHead(sandbox, 'git-work')).toBe(second);
});

test('the Git page offers no local merge into the default branch and no plain force push', async ({ sandbox, launch }) => {
  const worktree = await setUp(sandbox);
  commitFile(sandbox, worktree, 'a.txt', 'Mine');
  expect((await sandbox.primum(['push', '1'])).exitCode).toBe(0);
  const other = sandbox.clone('other');
  commitFile(sandbox, other, 'other.txt', 'Other work');
  sandbox.git(other, ['push', '-q', 'origin', 'main']);

  const primum = await launch();
  const lane = await openGit(primum);
  await expect(lane.getByRole('button', { name: 'Merge origin/main in' })).toBeVisible();
  await expect(lane.getByRole('button', { name: 'Rebase' })).toBeVisible();
  const page = primum.page;
  await expect(page.getByRole('button', { name: /into main|into the default branch/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /force/i })).toHaveCount(0);
  await expect(primum.main.getByRole('region', { name: 'main', exact: true }).getByRole('button', { name: /merge|push|rebase|delete|rename/i })).toHaveCount(0);

  await lane.getByRole('button', { name: 'Rebase' }).click();
  const dialog = page.getByRole('dialog', { name: /^Rebase the pushed branch git-work/ });
  await expect(dialog).toContainText('git push --force-with-lease=refs/heads/git-work:');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Git rules' }).click();
  const rules = page.getByRole('dialog', { name: 'Git rules' });
  await expect(rules.getByRole('row', { name: /Merge locally into the default branch/ })).toContainText('Not offered');
  await expect(rules.getByRole('row', { name: /Force push without a lease/ })).toContainText('Not offered');
});

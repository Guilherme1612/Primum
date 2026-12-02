import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import type { Sandbox } from '../../server/test/harness.ts';
import { installFakeGitHost, type FakeGitHost } from '../../server/src/modules/fake-git-host.ts';
import { bodyMost } from '../../server/src/pull-request-view.ts';
import { expect, test, type Primum } from './fixtures.ts';

const branch = 'ship-the-fix';

async function setUp(sandbox: Sandbox, host: FakeGitHost | null): Promise<string> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  host?.useRemote(clone);
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Ship the fix'])).exitCode).toBe(0);
  const worktree = join(realpathSync.native(sandbox.home), 'worktrees', 'app', branch);
  writeFileSync(join(worktree, 'fix.txt'), 'fix\n');
  sandbox.git(worktree, ['add', 'fix.txt']);
  sandbox.git(worktree, ['commit', '-q', '-m', 'Fix it']);
  return worktree;
}

async function openGit(primum: Primum) {
  await primum.page.getByRole('button', { name: 'Git', exact: true }).click();
  return primum.main.getByRole('region', { name: branch, exact: true });
}

const merges = (host: FakeGitHost) => host.calls().filter(([group, sub]) => group === 'pr' && sub === 'merge');

function textOutside(dialog: Locator): Promise<string[]> {
  return dialog.evaluate((box) => {
    const edge = box.getBoundingClientRect();
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const outside: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      if (text.width > 0 && (text.left < edge.left || text.right > edge.right)) outside.push(node.textContent ?? '');
    }
    return outside;
  });
}

test('a pull request opens from the form, shows its approvals and checks, and merges with an allowed method', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  host.set({ methods: ['squash', 'rebase'] });
  await setUp(sandbox, host);

  const primum = await launch();
  const { page } = primum;
  const lane = await openGit(primum);
  const line = lane.getByRole('group', { name: 'Pull request' });
  await line.getByRole('button', { name: 'Open pull request' }).click();
  const form = page.getByRole('dialog', { name: `Open a pull request from ${branch}` });
  await expect(form.getByRole('textbox', { name: 'Title' })).toHaveValue('Ship the fix');
  await expect(form).toContainText(`Pushes ${branch} to origin when it has new commits, then opens a pull request into main on`);
  await form.getByRole('textbox', { name: 'Body' }).fill('It fixes the login page.');
  await form.getByRole('button', { name: 'Open pull request' }).click();
  await expect(form).toHaveCount(0);
  await expect(line).toContainText('#1 open · Ship the fix');
  expect(host.pullRequestOf(branch)).toEqual({ number: 1, title: 'Ship the fix', body: 'It fixes the login page.', draft: false, state: 'open' });

  host.updatePullRequest(branch, { approvals: ['rev-one'], checks: [{ name: 'build', state: 'passed' }, { name: 'lint', state: 'pending' }] });
  await primum.main.getByRole('button', { name: 'Fetch' }).click();
  await expect(line).toContainText('1 approval · checks 1 passed, 1 pending');

  await primum.app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Reflect.set(globalThis, 'openedLinks', opened);
    shell.openExternal = async (url: string) => {
      opened.push(url);
    };
  });
  await line.getByRole('button', { name: 'Open in browser' }).click();
  await expect.poll(() => primum.app.evaluate(() => Reflect.get(globalThis, 'openedLinks'))).toEqual([expect.stringMatching(/^https:\/\/.+\/pull\/1$/)]);

  await line.getByRole('button', { name: 'Merge…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Merge the pull request #1' });
  await expect(dialog).toContainText('rev-one');
  await expect(dialog.getByRole('list', { name: 'Checks' })).toContainText('passed build');
  await expect(dialog.getByRole('list', { name: 'Checks' })).toContainText('pending lint');
  await expect(dialog.getByRole('radiogroup', { name: 'Merge method' }).getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { name: 'Squash and merge' })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'Rebase and merge' })).not.toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'Merge commit' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click();

  await expect(dialog).toHaveCount(0);
  await expect(lane).toHaveCount(0);
  await expect(primum.sidebar.getByRole('button', { name: 'Archived (1)' })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Undo' })).toContainText('Merged the pull request #1 with squash.');
  expect(host.pullRequestOf(branch)?.state).toBe('merged');
  expect(merges(host)).toEqual([expect.arrayContaining(['--squash'])]);
  expect(host.calls().flat()).not.toContain('--admin');
});

test('a blocked pull request shows why in the merge dialog with no Merge button, and a merge in the browser archives the Thread', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  await setUp(sandbox, host);
  expect((await sandbox.primum(['pr', 'create', '1', '--title', 'Ship the fix'])).exitCode).toBe(0);
  host.updatePullRequest(branch, { block: 'review-required', checks: [{ name: 'build', state: 'failed' }] });

  const primum = await launch();
  const { page } = primum;
  const lane = await openGit(primum);
  const line = lane.getByRole('group', { name: 'Pull request' });
  await expect(line).toContainText('0 approvals · checks 1 failed');
  await line.getByRole('button', { name: 'Merge…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Merge the pull request #1' });
  await expect(dialog.getByRole('note', { name: 'Why it cannot merge' })).toContainText('It cannot merge yet. It needs an approving review.');
  await expect(dialog.getByRole('button', { name: 'Merge', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);

  host.updatePullRequest(branch, { merged: true });
  await primum.main.getByRole('button', { name: 'Fetch' }).click();
  await expect(lane).toHaveCount(0);
  await expect(primum.sidebar.getByRole('button', { name: 'Archived (1)' })).toBeVisible();
  expect(merges(host)).toEqual([]);
});

test('the form keeps what the person typed when its step and the next read fail, and a closed form does not open again', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  await setUp(sandbox, host);

  const primum = await launch();
  const lane = await openGit(primum);
  const line = lane.getByRole('group', { name: 'Pull request' });
  await line.getByRole('button', { name: 'Open pull request' }).click();
  const form = primum.page.getByRole('dialog', { name: `Open a pull request from ${branch}` });
  const body = form.getByRole('textbox', { name: 'Body' });
  await body.fill('It fixes the login page.');

  host.set({ signedIn: false });
  await form.getByRole('button', { name: 'Open pull request' }).click();
  await expect(line).not.toContainText('No pull request');
  await expect(form).toBeVisible();
  await expect(body).toHaveValue('It fixes the login page.');
  await expect(form.getByRole('button', { name: 'Open pull request' })).toBeEnabled();
  expect(host.pullRequestOf(branch)).toBeUndefined();

  await form.getByRole('button', { name: 'Cancel' }).click();
  host.set({ signedIn: true });
  await primum.main.getByRole('button', { name: 'Fetch' }).click();
  await expect(line).toContainText('No pull request');
  await expect(form).toHaveCount(0);
});

test('the form and the merge dialog keep their text inside, and the merge dialog shows what was read when it opened', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  host.set({ methods: ['squash', 'rebase'] });
  await setUp(sandbox, host);

  const primum = await launch();
  const { page } = primum;
  const lane = await openGit(primum);
  const line = lane.getByRole('group', { name: 'Pull request' });
  await line.getByRole('button', { name: 'Open pull request' }).click();
  const form = page.getByRole('dialog', { name: `Open a pull request from ${branch}` });
  const body = form.getByRole('textbox', { name: 'Body' });
  await body.fill('x'.repeat(bodyMost + 1));
  await expect(body).toHaveValue('x'.repeat(bodyMost));
  await body.fill('It fixes the login page.');
  const title = 'MakeTheLoginPageLoadFaster'.repeat(6);
  await form.getByRole('textbox', { name: 'Title' }).fill(title);
  expect(await textOutside(form)).toEqual([]);
  await form.getByRole('button', { name: 'Open pull request' }).click();
  await expect(form).toHaveCount(0);

  host.updatePullRequest(branch, { checks: [{ name: 'build', state: 'failed' }, { name: 'build', state: 'passed' }] });
  await primum.main.getByRole('button', { name: 'Fetch' }).click();
  await expect(line).toContainText('0 approvals · checks 1 passed, 1 failed');
  await line.getByRole('button', { name: 'Merge…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Merge the pull request #1' });
  await expect(dialog).toContainText(title);
  await expect(dialog.getByRole('list', { name: 'Checks' }).getByRole('listitem')).toHaveText(['failed build', 'passed build']);
  expect(await textOutside(dialog)).toEqual([]);
  await expect(dialog.getByRole('radio', { name: 'Squash and merge' })).toBeChecked();

  host.set({ methods: ['merge'] });
  host.updatePullRequest(branch, { approvals: ['rev-one'] });
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Second thread'])).exitCode).toBe(0);
  await expect(line).toContainText('1 approval ·');
  await expect(dialog).toContainText('None yet');
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { name: 'Squash and merge' })).toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Merge', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(merges(host)).toEqual([]);
});

test('a Project whose remote no git host claims shows no pull request', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  await setUp(sandbox, null);

  const primum = await launch();
  const lane = await openGit(primum);
  await expect(lane.getByRole('button', { name: 'Commit…' })).toBeVisible();
  await expect(primum.main.getByRole('group', { name: 'Pull request' })).toHaveCount(0);
  await expect(primum.main.getByRole('button', { name: /pull request|Merge…/ })).toHaveCount(0);
  expect(host.calls()).toEqual([]);
});

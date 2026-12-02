import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killLikeReboot, type Sandbox } from '../../server/test/harness.ts';
import { expect, test } from './fixtures.ts';

async function talkedThread(sandbox: Sandbox): Promise<string> {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', 'Talk']);
  await sandbox.waitForOutput(1, 'tick 1');
  await sandbox.type(1, 'hello before the archive\r');
  await sandbox.waitForOutput(1, 'fake agent answered "hello before the archive"');
  return /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '';
}

test('an archived Thread opens read-only: its record, its saved Chat view and its saved terminal output', async ({ sandbox, launch }) => {
  await talkedThread(sandbox);
  expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);

  const primum = await launch();
  await expect(primum.sidebar.getByRole('button', { name: /Talk/ })).toHaveCount(0);
  await primum.sidebar.getByRole('button', { name: 'Archived (1)' }).click();
  await primum.sidebar.getByRole('button', { name: /Talk/ }).click();

  await expect(primum.main.getByText('Archived', { exact: true })).toBeVisible();
  const record = primum.main.getByRole('definition').filter({ hasText: 'talk' });
  await expect(record).toBeVisible();
  const chat = primum.main.getByRole('region', { name: 'Chat view' });
  await expect(chat).toContainText('hello before the archive');
  await expect(chat).toContainText('fake reply to: hello before the archive');
  await expect(primum.main.getByRole('textbox', { name: 'Prompt' })).toHaveCount(0);
  for (const name of [/Stop/, /Resume/, /Archive$/]) await expect(primum.main.getByRole('button', { name })).toHaveCount(0);

  await primum.main.getByRole('button', { name: 'Terminal' }).click();
  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent started session');
  await expect(terminal).toContainText('fake agent answered');
  await terminal.click();
  await primum.page.keyboard.type('typed after the archive');
  await primum.page.waitForTimeout(300);
  expect(sandbox.terminalOutput(1)).not.toContain('typed after the archive');
});

test('Archive with uncommitted changes asks: Keep the worktree changes nothing, Discard and archive archives', async ({ sandbox, launch }) => {
  const worktree = await talkedThread(sandbox);
  writeFileSync(join(worktree, 'notes.txt'), 'draft');
  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: /Talk/ }).click();

  await primum.main.getByRole('button', { name: 'Archive' }).click();
  const dialog = primum.page.getByRole('dialog', { name: /Archive the Thread 1/ });
  await expect(dialog).toContainText('notes.txt');
  await dialog.getByRole('button', { name: 'Keep the worktree' }).click();
  await expect(dialog).toHaveCount(0);
  expect(existsSync(join(worktree, 'notes.txt'))).toBe(true);

  await primum.main.getByRole('button', { name: 'Archive' }).click();
  await dialog.getByRole('button', { name: 'Discard and archive' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(primum.main.getByText('Archived', { exact: true })).toBeVisible();
  await expect(primum.sidebar.getByRole('button', { name: 'Archived (1)' })).toBeVisible();
  expect(existsSync(worktree)).toBe(false);
});

test('Remove project in the project bar menu asks with the Dialog when a Thread is live', async ({ sandbox, launch }) => {
  const worktree = await talkedThread(sandbox);
  const primum = await launch();
  await primum.bar.getByRole('button', { name: 'app' }).click();
  await primum.page.getByRole('menuitem', { name: 'Remove project…' }).click();

  const dialog = primum.page.getByRole('dialog', { name: 'Remove the Project app' });
  await expect(dialog).toContainText('1 Live thread: 1 (Talk)');
  await dialog.getByRole('button', { name: 'Remove project' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(primum.sidebar.getByRole('region', { name: 'app' })).toHaveCount(0);
  expect(await primum.barNames()).toEqual([]);
  expect(existsSync(worktree)).toBe(false);
});

test('a Thread that a restart interrupted shows why, and opening it resumes its session below the saved output', async ({ sandbox, launch }) => {
  await talkedThread(sandbox);
  await sandbox.type(1, 'work\r');
  await sandbox.waitForStatus(1, 'working');
  await killLikeReboot(sandbox, [1]);
  await sandbox.startServer();

  const primum = await launch();
  await expect(primum.sidebar.getByRole('button', { name: /Talk/ }).getByRole('img', { name: 'Needs me' })).toBeVisible();
  await primum.sidebar.getByRole('button', { name: /Talk/ }).click();
  await sandbox.waitForOutput(1, 'fake agent resumed session');
  const output = sandbox.terminalOutput(1);
  expect(output.indexOf('fake agent answered')).toBeLessThan(output.indexOf('fake agent resumed session'));
  await expect(primum.main.getByRole('region', { name: 'Chat view' })).toContainText('fake reply to: hello before the archive');
  await expect(primum.sidebar.getByRole('button', { name: /Talk/ }).getByRole('img', { name: 'Needs me' })).toHaveCount(0);
  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'thread-interrupted', thread: 1, status: 'working' }));
});

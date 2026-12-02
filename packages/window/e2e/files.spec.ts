import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from '../../server/test/harness.ts';
import { expect, test, type Primum } from './fixtures.ts';

// A Project whose default branch holds readme.md and src/app.ts, and one Thread on it.
async function setUp(sandbox: Sandbox): Promise<{ main: string; worktree: string }> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  mkdirSync(join(clone, 'src'));
  writeFileSync(join(clone, 'readme.md'), 'one\ntwo\nthree\n');
  writeFileSync(join(clone, 'src', 'app.ts'), 'export const app = 1;\n');
  sandbox.git(clone, ['add', '-A']);
  sandbox.git(clone, ['commit', '-q', '-m', 'files']);
  sandbox.git(clone, ['push', '-q', 'origin', 'main']);
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Files work'])).exitCode).toBe(0);
  return { main: realpathSync.native(clone), worktree: join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'files-work') };
}

async function openFiles(primum: Primum) {
  await primum.page.getByRole('button', { name: 'Files', exact: true }).click();
  return primum.main.getByRole('navigation', { name: 'Files' });
}

test('a file opens from the tree, takes an edit, and Ctrl+S saves it to the Thread worktree; the diff shows the line', async ({ sandbox, launch }) => {
  const { worktree } = await setUp(sandbox);

  const primum = await launch();
  const tree = await openFiles(primum);
  await expect(primum.main.getByRole('combobox', { name: 'Folder' })).toHaveValue('thread:1');
  await tree.getByRole('button', { name: 'readme.md' }).click();
  const editor = primum.main.getByRole('textbox', { name: 'Text of readme.md' });
  await expect(editor).toContainText('three');

  await editor.click();
  await primum.page.keyboard.press('Control+End');
  await primum.page.keyboard.type('four');
  await expect(primum.main.getByText('Unsaved')).toBeVisible();
  await primum.page.keyboard.press('Control+s');
  await expect(primum.main.getByRole('status').filter({ hasText: 'Saved readme.md.' })).toBeVisible();
  await expect(primum.main.getByText('Unsaved')).toHaveCount(0);
  expect(readFileSync(join(worktree, 'readme.md'), 'utf8')).toBe('one\ntwo\nthree\nfour');

  await primum.main.getByRole('button', { name: 'Diff', exact: true }).click();
  const diff = primum.main.getByRole('region', { name: 'Changes against main' });
  const changed = diff.getByRole('region', { name: 'readme.md' });
  await expect(changed.getByRole('insertion')).toHaveText(['four']);
  await expect(changed.getByRole('deletion')).toHaveCount(0);
  await expect(diff.getByRole('region', { name: 'src/app.ts' })).toHaveCount(0);
});

test('Ctrl+P opens a file by name', async ({ sandbox, launch }) => {
  await setUp(sandbox);

  const primum = await launch();
  await openFiles(primum);
  await primum.page.keyboard.press('Control+p');
  const finder = primum.page.getByRole('dialog', { name: 'Open a file' });
  await finder.getByRole('textbox', { name: 'File name' }).fill('app');
  await expect(finder.getByRole('option').first()).toContainText('app.ts');
  await primum.page.keyboard.press('Enter');
  await expect(finder).toHaveCount(0);

  await expect(primum.main.getByRole('textbox', { name: 'Text of src/app.ts' })).toContainText('export const app = 1;');
  await expect(primum.main.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'src' })).toHaveAttribute('aria-expanded', 'true');
});

test('the Main checkout opens read-only and refuses an edit', async ({ sandbox, launch }) => {
  const { main } = await setUp(sandbox);

  const primum = await launch();
  const tree = await openFiles(primum);
  await primum.main.getByRole('combobox', { name: 'Folder' }).selectOption({ label: 'app · Main checkout (read-only)' });
  await expect(primum.main.getByRole('status').filter({ hasText: 'Read-only: this is the Main checkout.' })).toBeVisible();
  await expect(primum.main.getByRole('button', { name: 'Diff', exact: true })).toHaveCount(0);

  await tree.getByRole('button', { name: 'readme.md' }).click();
  const editor = primum.main.getByRole('textbox', { name: 'Text of readme.md' });
  await expect(editor).toContainText('three');
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await editor.click();
  await primum.page.keyboard.type('changed');
  await primum.page.keyboard.press('Control+s');

  await expect(primum.main.getByRole('alert')).toContainText('The Main checkout is read-only');
  await expect(editor).not.toContainText('changed');
  await expect(primum.main.getByRole('button', { name: 'Save' })).toHaveCount(0);
  expect(readFileSync(join(main, 'readme.md'), 'utf8')).toBe('one\ntwo\nthree\n');
  expect(sandbox.git(main, ['status', '--porcelain'])).toBe('');
});

test('at 800 px wide, every control of the Files page stays inside the window', async ({ sandbox, launch }) => {
  await setUp(sandbox);

  const primum = await launch();
  const tree = await openFiles(primum);
  await tree.getByRole('button', { name: 'readme.md' }).click();
  await primum.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(800, 700));
  await expect.poll(() => primum.page.evaluate(() => window.innerWidth)).toBe(800);

  for (const name of ['Folder', 'File', 'Diff', 'Open file…', 'Refresh', 'Save']) {
    const control = name === 'Folder' ? primum.main.getByRole('combobox', { name }) : primum.main.getByRole('button', { name, exact: true });
    const box = (await control.boundingBox())!;
    expect(box.width, name).toBeGreaterThan(20);
    expect(box.x + box.width, name).toBeLessThanOrEqual(800);
  }
});

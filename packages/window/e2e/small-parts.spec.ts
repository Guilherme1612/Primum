import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from '../../server/test/harness.ts';
import { expect, test, type Primum } from './fixtures.ts';

async function startThread(sandbox: Sandbox, title: string, agent = 'fake', project = 'app'): Promise<string> {
  const started = await sandbox.primum(['thread', 'new', project, '--agent', agent, '--title', title]);
  expect(started.exitCode).toBe(0);
  const id = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(id, agent === 'fake' ? 'fake agent started session' : 'tick 1');
  return /worktree: (.+)$/m.exec(started.stdout)?.[1] ?? '';
}

async function oneThread(sandbox: Sandbox, launch: () => Promise<Primum>, title: string): Promise<{ primum: Primum; worktree: string }> {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  const worktree = await startThread(sandbox, title);
  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: new RegExp(title) }).click();
  await expect(primum.main.getByRole('heading', { name: title })).toBeVisible();
  return { primum, worktree };
}

const clicks = (sandbox: Sandbox, command: string) =>
  sandbox.logLines().filter((line) => line['event'] === 'command' && line['command'] === command && line['by'] === 'click');

test('a Thread is renamed from its actions menu, and pinned and unpinned from its sidebar row', async ({ sandbox, launch }) => {
  const { primum } = await oneThread(sandbox, launch, 'Old title');

  await primum.main.getByRole('button', { name: 'Thread actions' }).click();
  await primum.page.getByRole('menu', { name: 'Old title actions' }).getByRole('menuitem', { name: 'Rename…' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'Rename thread' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill('Fix the login page');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(primum.main.getByRole('heading', { name: 'Fix the login page' })).toBeVisible();

  const pinned = primum.sidebar.getByRole('region', { name: 'Pinned' });
  const app = primum.sidebar.getByRole('region', { name: 'app' });
  await expect(pinned).toContainText('No pinned threads.');
  await app.getByRole('button', { name: /Fix the login page/ }).click({ button: 'right' });
  await primum.page.getByRole('menuitem', { name: 'Pin' }).click();
  await expect(pinned.getByRole('button', { name: /Fix the login page/ })).toBeVisible();
  await expect(app.getByRole('button', { name: /Fix the login page/ })).toHaveCount(0);
  await expect(app).toContainText('Its live threads are pinned.');

  await pinned.getByRole('button', { name: /Fix the login page/ }).click({ button: 'right' });
  await primum.page.getByRole('menuitem', { name: 'Unpin' }).click();
  await expect(pinned).toContainText('No pinned threads.');
  await expect(app.getByRole('button', { name: /Fix the login page/ })).toBeVisible();

  expect(clicks(sandbox, 'thread rename')).toEqual([expect.objectContaining({ result: 'ok' })]);
  expect(clicks(sandbox, 'thread pin').map((line) => line['result'])).toEqual(['ok', 'ok']);
  expect(JSON.stringify(sandbox.logLines())).not.toContain('login page');
});

test('the sidebar search keeps the Threads whose title, branch or Project name holds the text', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await sandbox.primum(['project', 'add', sandbox.clone('shop')]);
  await startThread(sandbox, 'Fix login');
  await startThread(sandbox, 'Write docs', 'fake', 'shop');
  expect((await sandbox.primum(['thread', 'pin', '2'])).exitCode).toBe(0);
  const primum = await launch();
  const search = primum.sidebar.getByRole('searchbox', { name: 'Search threads' });
  const login = primum.sidebar.getByRole('button', { name: /Fix login/ });
  const docs = primum.sidebar.getByRole('button', { name: /Write docs/ });
  await expect(login).toBeVisible();
  await expect(docs).toBeVisible();

  await search.fill('LOGIN');
  await expect(login).toBeVisible();
  await expect(docs).toHaveCount(0);
  await expect(primum.sidebar.getByRole('region', { name: 'shop' })).toHaveCount(0);

  // A pinned match shows in Pinned; its Project, with no other row, does not show.
  await search.fill('write-d');
  await expect(primum.sidebar.getByRole('region', { name: 'Pinned' }).getByRole('button', { name: /Write docs/ })).toBeVisible();
  await expect(primum.sidebar.getByRole('region', { name: 'shop' })).toHaveCount(0);
  await expect(login).toHaveCount(0);

  await search.fill('shop');
  await expect(docs).toBeVisible();
  await expect(login).toHaveCount(0);

  await search.fill('nothing like it');
  await expect(primum.sidebar).toContainText('No thread matches.');

  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(login).toBeVisible();
  await expect(docs).toBeVisible();
  // A view change, not a Command.
  expect(sandbox.logLines().filter((line) => line['by'] === 'click')).toEqual([]);
});

test('Ctrl+K from the terminal opens the command palette, which runs a Command with its arguments and shows the reply', async ({ sandbox, launch }) => {
  const { primum } = await oneThread(sandbox, launch, 'Palette');
  await primum.main.getByRole('region', { name: 'Terminal view' }).click();
  await primum.page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  const palette = primum.page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  // The palette lists the server's command table, with the pages of the window.
  await expect(palette.getByRole('option', { name: /primum settings set/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /Files page/ })).toBeVisible();

  await palette.getByRole('textbox', { name: 'Command' }).fill('thread pin');
  await palette.getByRole('textbox', { name: 'Command' }).press('Enter');
  const args = palette.getByRole('textbox', { name: 'Arguments' });
  await expect(args).toHaveValue('1 ');
  await args.press('Enter');
  await expect(palette.getByRole('status', { name: 'Reply' })).toHaveText('Pinned the Thread 1.');
  await expect(primum.sidebar.getByRole('region', { name: 'Pinned' }).getByRole('button', { name: /Palette/ })).toBeVisible();
  await primum.page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  // The terminal did not get the key.
  expect(sandbox.terminalOutput(1)).not.toContain('fake agent got');

  // A wrong argument shows the server's own reply.
  await primum.page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
  await palette.getByRole('textbox', { name: 'Command' }).fill('diagnostics bundle');
  await expect(palette.getByRole('option')).toHaveText([/primum diagnostics save/]);
  await palette.getByRole('textbox', { name: 'Command' }).press('Enter');
  await args.fill('--nope');
  await args.press('Enter');
  await expect(palette.getByRole('alert', { name: 'Reply' })).toContainText('It takes no argument but --crash-dumps.');
  await primum.page.keyboard.press('Escape');

  expect(clicks(sandbox, 'thread pin')).toEqual([expect.objectContaining({ result: 'ok' })]);
});

test('the Thread shell opens in the Thread worktree, a second one is refused, and exit closes it', async ({ sandbox, launch }) => {
  const { primum, worktree } = await oneThread(sandbox, launch, 'Shell');
  const openShell = async () => {
    await primum.main.getByRole('button', { name: 'Thread actions' }).click();
    await primum.page.getByRole('menuitem', { name: 'Open Thread shell' }).click();
  };
  await expect(primum.main.getByRole('region', { name: 'Thread shell' })).toHaveCount(0);
  await openShell();
  const shell = primum.main.getByRole('region', { name: 'Thread shell' });
  await expect(shell).toBeVisible();
  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toBeVisible();

  await shell.click();
  await primum.page.keyboard.type(process.platform === 'win32' ? 'cd' : 'pwd');
  await primum.page.keyboard.press('Enter');
  await expect(shell).toContainText(worktree);
  expect(sandbox.terminalOutput(1)).not.toContain('fake agent got');

  await openShell();
  await expect(primum.page.getByRole('alert')).toContainText('The Thread 1 has its Thread shell open already; a Thread has one at most.');

  await shell.click();
  await primum.page.keyboard.type('exit');
  await primum.page.keyboard.press('Enter');
  await expect(shell).toHaveCount(0);
  expect(clicks(sandbox, 'shell open').map((line) => line['result'])).toEqual(['ok', 'refused']);
});

test('a hand edit of settings.json changes the prompt box with no restart', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await startThread(sandbox, 'Talk', 'fake-chat');
  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: /Talk/ }).click();
  await expect(primum.main.getByRole('form', { name: 'Dock' })).toBeVisible();

  writeFileSync(join(sandbox.home, 'settings.json'), `${JSON.stringify({ promptBox: 'line', mine: true }, null, 2)}\n`);
  await expect(primum.main.getByRole('form', { name: 'Line' })).toBeVisible();
  await expect(primum.main.getByRole('form', { name: 'Dock' })).toHaveCount(0);

  expect((await sandbox.primum(['settings', 'set', 'promptBox', 'dock'])).exitCode).toBe(0);
  await expect(primum.main.getByRole('form', { name: 'Dock' })).toBeVisible();
});

import { once } from 'node:events';
import { join } from 'node:path';
import { expect, test, type Primum } from './fixtures.ts';

async function shownTick(primum: Primum): Promise<number> {
  const text = (await primum.main.getByRole('region', { name: 'Terminal view' }).textContent()) ?? '';
  return Math.max(0, ...[...text.matchAll(/tick (\d+)/g)].map((match) => Number(match[1])));
}

function savedTick(output: string): number {
  return Math.max(0, ...[...output.matchAll(/tick (\d+)/g)].map((match) => Number(match[1])));
}

test('a Thread started in the New thread dialog keeps printing after the window quits, and opens again with its saved output', async ({ sandbox, launch }) => {
  sandbox.env['PRIMUM_FAKE_AGENT_TICK_MS'] = '1000';
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);

  const first = await launch();
  await first.sidebar.getByRole('button', { name: 'New thread in app' }).click();
  const dialog = first.page.getByRole('dialog', { name: 'New thread' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill('Count up');
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('fake');
  await expect(dialog.getByRole('textbox', { name: 'Base branch' })).toHaveValue('main');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(dialog).toHaveCount(0);

  const terminal = first.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent started session');
  await expect.poll(() => shownTick(first)).toBeGreaterThanOrEqual(2);
  await expect(first.sidebar.getByRole('region', { name: 'app' }).getByRole('button', { name: /Count up/ })).toBeVisible();

  await terminal.click();
  await first.page.keyboard.type('q');
  await expect(terminal).toContainText('fake agent got "q"');

  await first.app.close();
  const atClose = savedTick(sandbox.terminalOutput(1));
  await sandbox.waitForOutput(1, `tick ${atClose + 2}`);

  const second = await launch();
  await second.sidebar.getByRole('button', { name: /Count up/ }).click();
  const reopened = second.main.getByRole('region', { name: 'Terminal view' });
  await expect(reopened).toContainText('fake agent started session');
  await expect(reopened).toContainText('fake agent got "q"');
  const reopenedAt = savedTick(sandbox.terminalOutput(1));
  await expect.poll(() => shownTick(second), { timeout: 20_000 }).toBeGreaterThan(reopenedAt + 1);

  expect(sandbox.logLines().filter((line) => line['event'] === 'command').map(({ command, by, result }) => ({ command, by, result }))).toEqual([
    { command: 'project add', by: 'user-cli', result: 'ok' },
    { command: 'thread new', by: 'click', result: 'ok' },
  ]);
});

test('Branch in the New thread dialog starts the Thread on an existing branch', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  const app = sandbox.clone('app');
  sandbox.git(app, ['switch', '--quiet', '-c', 'notes']);
  sandbox.git(app, ['commit', '--quiet', '--allow-empty', '-m', 'notes work']);
  sandbox.git(app, ['switch', '--quiet', 'main']);
  await sandbox.primum(['project', 'add', app]);

  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: 'New thread in app' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'New thread' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill('Release notes');
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('fake');
  await expect(dialog.getByRole('textbox', { name: 'Branch', exact: true })).toHaveValue('');
  await dialog.getByRole('textbox', { name: 'Branch', exact: true }).fill('notes');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(dialog).toHaveCount(0);

  await expect(primum.main.getByTitle('Branch', { exact: true })).toHaveText('notes');
  await sandbox.waitForOutput(1, 'fake agent started session');
  expect(sandbox.git(join(sandbox.home, 'worktrees', 'app', 'notes'), ['log', '-1', '--format=%s']).trim()).toBe('notes work');
});

test('a Thread started while the Git page is open shows in place of the Git page', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);

  const primum = await launch();
  const git = primum.page.getByRole('button', { name: 'Git', exact: true });
  await git.click();
  await expect(git).toHaveAttribute('aria-pressed', 'true');
  await primum.sidebar.getByRole('button', { name: 'New thread in app' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'New thread' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill('From the Git page');
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('fake');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(dialog).toHaveCount(0);

  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toContainText('fake agent started session');
  await expect(git).toHaveAttribute('aria-pressed', 'false');
});

test("the sidebar mark follows the Agent's hooks: working, finished, needs me, and none once stopped", async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Marks']);
  await sandbox.waitForOutput(1, 'tick 1');

  const primum = await launch();
  const thread = primum.sidebar.getByRole('button', { name: /Marks/ });
  await thread.click();
  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent started session');
  await expect(thread.getByRole('img')).toHaveCount(0);

  await terminal.click();
  for (const [line, mark] of [['work', 'Working'], ['finish', 'Finished'], ['ask', 'Needs me']] as const) {
    await primum.page.keyboard.type(line);
    await primum.page.keyboard.press('Enter');
    await expect(thread.getByRole('img', { name: mark })).toBeVisible();
    await expect(thread.getByRole('img')).toHaveCount(1);
  }

  await sandbox.primum(['thread', 'stop', '1']);
  await expect(thread.getByRole('img')).toHaveCount(0);
});

test('Stop all agents and quit stops every Agent, then quits the window', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  for (const title of ['One', 'Two']) await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title]);
  await sandbox.waitForOutput(2, 'tick 1');

  const primum = await launch();
  await expect(primum.sidebar.getByRole('button', { name: /Two/ })).toBeVisible();
  const exited = once(primum.app.process(), 'exit');
  await primum.bar.getByRole('button', { name: 'Stop all agents and quit' }).click();
  await exited;

  expect((await sandbox.primum(['thread', 'list'])).stdout.match(/ stopped /g)).toHaveLength(2);
  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'command', command: 'stop --all', by: 'click', result: 'ok' }));
});

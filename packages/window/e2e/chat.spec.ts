import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from '../../server/test/harness.ts';
import { expect, test, type Primum } from './fixtures.ts';

async function openChatThread(sandbox: Sandbox, launch: () => Promise<Primum>): Promise<Primum> {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', 'Talk']);
  await sandbox.waitForOutput(1, 'tick 1');
  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: /Talk/ }).click();
  return primum;
}

test('a message from the Dock reaches the Agent, and its reply shows in the Chat view', async ({ sandbox, launch }) => {
  const primum = await openChatThread(sandbox, launch);
  const chat = primum.main.getByRole('region', { name: 'Chat view' });
  await expect(chat).toBeVisible();
  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toHaveCount(0);
  await expect(primum.main.getByRole('form', { name: 'Line' })).toHaveCount(0);

  const prompt = primum.main.getByRole('form', { name: 'Dock' }).getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('hello from the dock');
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('');
  await expect(chat).toContainText('hello from the dock');
  await expect(chat).toContainText('fake reply to: hello from the dock');
  await expect(chat).toContainText('echo fake');
  await expect(chat).toContainText('fake output');

  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'command', command: 'thread send', by: 'click', result: 'ok' }));
});

test('with "promptBox": "line" in settings.json, the Line sends the message', async ({ sandbox, launch }) => {
  writeFileSync(join(sandbox.home, 'settings.json'), JSON.stringify({ promptBox: 'line' }));
  const primum = await openChatThread(sandbox, launch);
  await expect(primum.main.getByRole('form', { name: 'Dock' })).toHaveCount(0);

  const prompt = primum.main.getByRole('form', { name: 'Line' }).getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('hello from the line');
  await prompt.press('Enter');
  await expect(primum.main.getByRole('region', { name: 'Chat view' })).toContainText('fake reply to: hello from the line');
});

test('Ctrl+backtick switches between the Chat view and the Terminal view of the same session', async ({ sandbox, launch }) => {
  const primum = await openChatThread(sandbox, launch);
  const chat = primum.main.getByRole('region', { name: 'Chat view' });
  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(chat).toBeVisible();

  await primum.page.keyboard.press('Control+Backquote');
  await expect(terminal).toContainText('fake agent started session');
  await expect(chat).toHaveCount(0);
  await primum.page.keyboard.press('Control+Backquote');
  await expect(chat).toBeVisible();
  await expect(terminal).toHaveCount(0);
  expect(sandbox.terminalOutput(1)).not.toContain('fake agent got "\\u0000"');
});

test('`/` lists the Agent\'s commands, and one whose menu only the terminal draws switches to the Terminal view', async ({ sandbox, launch }) => {
  const primum = await openChatThread(sandbox, launch);
  const prompt = primum.main.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('/');
  const list = primum.main.getByRole('listbox', { name: 'Commands' });
  await expect(list.getByRole('option')).toHaveText([/\/model/, /\/fake-skill/]);
  await prompt.fill('/mo');
  await expect(list.getByRole('option')).toHaveText([/\/model/]);
  await prompt.press('Enter');

  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent got "/model"');
  await expect(primum.main.getByRole('region', { name: 'Chat view' })).toHaveCount(0);
});

test('after the command list fails to load, the next `/` asks for it again', async ({ sandbox, launch }) => {
  const primum = await openChatThread(sandbox, launch);
  const prompt = primum.main.getByRole('textbox', { name: 'Prompt' });
  const list = primum.main.getByRole('listbox', { name: 'Commands' });
  await expect(primum.main.getByRole('region', { name: 'Chat view' })).toBeVisible();

  // With no run file, the window cannot reach the server, as when it is down.
  const runFile = join(sandbox.home, 'run.json');
  renameSync(runFile, `${runFile}.away`);
  try {
    await prompt.fill('/');
    await expect(list).toContainText('No command list: Primum is not running.');
  } finally {
    renameSync(`${runFile}.away`, runFile);
  }

  await prompt.fill('');
  await prompt.fill('/');
  await expect(list.getByRole('option')).toHaveText([/\/model/, /\/fake-skill/]);
});

test('an unknown block makes the Thread fall back to the Terminal view, and the window says why', async ({ sandbox, launch }) => {
  const primum = await openChatThread(sandbox, launch);
  const chat = primum.main.getByRole('region', { name: 'Chat view' });
  await expect(chat).toBeVisible();

  await sandbox.type(1, 'drift\r');
  await sandbox.waitForOutput(1, 'fake agent sent an unknown block');
  await expect(primum.main.getByRole('status')).toContainText('Primum does not know the hologram format');
  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toContainText('fake agent sent an unknown block');
  await expect(chat).toHaveCount(0);
  await expect(primum.main.getByRole('group', { name: 'View' })).toHaveCount(0);
  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'reader-drift', thread: 1, kind: 'hologram' }));
});

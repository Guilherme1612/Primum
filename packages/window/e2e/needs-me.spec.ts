import type { Sandbox } from '../../server/test/harness.ts';
import { expect, test, type Primum } from './fixtures.ts';

async function openThreads(sandbox: Sandbox, launch: () => Promise<Primum>, titles: string[], env: NodeJS.ProcessEnv = {}): Promise<Primum> {
  await sandbox.startServer(env);
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  for (const [index, title] of titles.entries()) {
    await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', title]);
    await sandbox.waitForOutput(index + 1, 'tick 1');
  }
  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: new RegExp(titles[0] ?? '') }).click();
  return primum;
}

const chatOf = (primum: Primum) => primum.main.getByRole('region', { name: 'Chat view' });

test('Allow on an Approval request card lets the Agent go on, and the card and the count clear', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'ask\r');
  const card = chatOf(primum).getByRole('group', { name: 'Approval request' });
  await expect(card).toContainText('The Agent asks to use Bash');
  await expect(card).toContainText('fake command words');
  await expect(primum.page.getByRole('button', { name: /1 needs you/ })).toBeVisible();

  await card.getByRole('button', { name: 'Allow' }).click();
  await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision allow');
  await sandbox.waitForOutput(1, 'fake agent ran fake-call-1');
  await expect(card).toHaveCount(0);
  await expect(primum.page.getByRole('button', { name: /needs you/ })).toHaveCount(0);
  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'command', command: 'thread answer', by: 'click', result: 'ok' }));
});

test('a choice on a Question card answers the Agent', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'question\r');
  const card = chatOf(primum).getByRole('group', { name: 'Question' });
  await expect(card).toContainText('Which color?');
  await card.getByRole('button', { name: 'Blue' }).click();
  await sandbox.waitForOutput(1, 'fake agent got the answers {"Which color?":"Blue"}');
  await expect(card).toHaveCount(0);
});

test('an answer typed in the Terminal view clears the card', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'ask\r');
  const card = chatOf(primum).getByRole('group', { name: 'Approval request' });
  await expect(card).toBeVisible();

  await primum.page.keyboard.press('Control+Backquote');
  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent got "ask\\r"');
  await terminal.click();
  await primum.page.keyboard.type('yes');
  await primum.page.keyboard.press('Enter');
  await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision none');

  await primum.page.keyboard.press('Control+Backquote');
  await expect(chatOf(primum)).toBeVisible();
  await expect(card).toHaveCount(0);
});

test('a hold that ends with no answer points the card to the Terminal view', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk'], { PRIMUM_TEST_HOLD_MS: '1500' });
  await sandbox.type(1, 'ask\r');
  const card = chatOf(primum).getByRole('group', { name: 'Approval request' });
  await expect(card.getByRole('button', { name: 'Allow' })).toBeVisible();
  await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision none');
  await expect(card.getByRole('button', { name: 'Allow' })).toHaveCount(0);

  await card.getByRole('button', { name: 'Answer in the Terminal view' }).click();
  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toContainText('fake agent started session');
});

test('a crash shows the Stop on error card, and Resume clears it', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'crash\r');
  const card = chatOf(primum).getByRole('group', { name: 'Stop on error' });
  await expect(card).toContainText('The Agent hit a rate limit.');
  await expect(card).toContainText('fake failure words');
  await expect(card.getByRole('button', { name: 'Open Terminal view' })).toBeVisible();
  await expect(card).toContainText('The Agent stopped.');

  await card.getByRole('button', { name: 'Resume' }).click();
  await sandbox.waitForOutput(1, 'fake agent resumed session');
  await expect(card).toHaveCount(0);
  await expect(primum.sidebar.getByRole('button', { name: /Talk/ }).getByRole('img', { name: 'Needs me' })).toHaveCount(0);
});

test('the Stop on error card of an Agent that stays alive has Resume, and Resume starts the session again', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'run hook fake-chat StopFailure\r');
  const card = chatOf(primum).getByRole('group', { name: 'Stop on error' });
  await expect(card).toContainText('The Agent waits in its terminal.');
  await expect(card.getByRole('button', { name: 'Open Terminal view' })).toBeVisible();

  await card.getByRole('button', { name: 'Resume' }).click();
  await sandbox.waitForOutput(1, 'fake agent resumed session');
  await expect(card).toHaveCount(0);
  expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ event: 'command', command: 'thread resume', by: 'click', result: 'ok' }));
});

test('a double click on Resume resumes the Agent once', async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk']);
  await sandbox.type(1, 'crash\r');
  const card = chatOf(primum).getByRole('group', { name: 'Stop on error' });
  await expect(card).toContainText('The Agent stopped.');
  await card.getByRole('button', { name: 'Resume' }).dblclick();
  await sandbox.waitForOutput(1, 'fake agent resumed session');
  await expect(card).toHaveCount(0);

  // A second resume would reach the server right after the first; give it the time to land.
  await primum.page.waitForTimeout(1000);
  expect(sandbox.logLines().filter((line) => line['event'] === 'command' && line['command'] === 'thread resume')).toHaveLength(1);
  await expect(primum.page.getByRole('alert')).toHaveCount(0);
});

test('Ctrl+J opens the Thread that waited longest',async ({ sandbox, launch }) => {
  const primum = await openThreads(sandbox, launch, ['Talk', 'Other', 'Third']);
  await sandbox.type(2, 'ask\r');
  await expect(primum.page.getByRole('button', { name: /1 needs you/ })).toBeVisible();
  await sandbox.type(3, 'question\r');
  await expect(primum.page.getByRole('button', { name: /2 need you/ })).toBeVisible();

  await expect(primum.main.getByRole('heading', { name: 'Talk' })).toBeVisible();
  await primum.page.keyboard.press('Control+KeyJ');
  await expect(primum.main.getByRole('heading', { name: 'Other' })).toBeVisible();
  await expect(chatOf(primum).getByRole('group', { name: 'Approval request' })).toBeVisible();
  expect(sandbox.terminalOutput(2)).not.toContain('fake agent got "\\n"');

  await chatOf(primum).getByRole('button', { name: 'Deny' }).click();
  await expect(primum.page.getByRole('button', { name: /1 needs you/ })).toBeVisible();
  await primum.page.getByRole('button', { name: /1 needs you/ }).click();
  await expect(primum.main.getByRole('heading', { name: 'Third' })).toBeVisible();
});

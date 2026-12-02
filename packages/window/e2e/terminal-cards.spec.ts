import { expect, test } from './fixtures.ts';

test('a Thread with no Chat view shows the hook hint until a hook arrives, and its cards in a strip above the terminal', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Strip']);
  await sandbox.waitForOutput(1, 'tick 1');

  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: /Strip/ }).click();
  const terminal = primum.main.getByRole('region', { name: 'Terminal view' });
  await expect(terminal).toContainText('fake agent started session');
  const hint = primum.main.getByRole('status').filter({ hasText: "Fake agent skips Primum's hooks until you trust them." });
  await expect(hint).toBeVisible();

  await terminal.click();
  await primum.page.keyboard.type('work');
  await primum.page.keyboard.press('Enter');
  await expect(hint).toHaveCount(0);

  await primum.page.keyboard.type('ask');
  await primum.page.keyboard.press('Enter');
  const strip = primum.main.getByRole('region', { name: 'Needs me' });
  const card = strip.getByRole('group', { name: 'Approval request' });
  await expect(card).toContainText('The Agent asks to use Bash');
  await expect(card).toContainText('fake command words');
  await expect(card.getByRole('button', { name: 'Answer in the Terminal view' })).toHaveCount(0);
  await expect(card).not.toContainText('Prompt box');
  const stripBox = await strip.boundingBox();
  const terminalBox = await terminal.boundingBox();
  expect(stripBox && terminalBox && stripBox.y + stripBox.height <= terminalBox.y + 1).toBe(true);

  await card.getByRole('button', { name: 'Allow' }).click();
  await expect(card).toHaveCount(0);
  await expect(strip).toHaveCount(0);
  await expect(terminal).toContainText('decision allow');
  await sandbox.waitForOutput(1, 'fake agent hook PermissionRequest exit 0 decision allow');
});

test('a Question card with choices in the strip above the terminal answers the Agent', async ({ sandbox, launch }) => {
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);
  await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Strip']);
  await sandbox.waitForOutput(1, 'tick 1');

  const primum = await launch();
  await primum.sidebar.getByRole('button', { name: /Strip/ }).click();
  await sandbox.type(1, 'question\r');
  const card = primum.main.getByRole('region', { name: 'Needs me' }).getByRole('group', { name: 'Question' });
  await expect(card).toContainText('Which color?');
  await card.getByRole('button', { name: 'Blue' }).click();
  await sandbox.waitForOutput(1, 'fake agent got the answers {"Which color?":"Blue"}');
  await expect(card).toHaveCount(0);
});

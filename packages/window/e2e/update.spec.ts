import { createHash } from 'node:crypto';
import { installFakeGitHost } from '../../server/src/modules/fake-git-host.ts';
import { fakeRelease } from '../../server/test/fake-release.ts';
import { expect, test } from './fixtures.ts';

const wrongHash = createHash('sha512').update('not the installer').digest('base64');

test.skip(process.platform !== 'win32', 'Primum updates itself on Windows only for now.');

test('the update card of a release that stops all agents offers both ways, shows a bad hash, and holds while an Agent works', async ({ sandbox, launch }) => {
  const host = installFakeGitHost(sandbox);
  sandbox.env['PRIMUM_TEST_VERSION'] = '0.1.0';
  sandbox.env['PRIMUM_TEST_UPDATE_MS'] = '300';
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Keep working']);
  const thread = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(thread, 'fake agent started session');
  await sandbox.type(thread, 'work\r');
  await sandbox.waitForStatus(thread, 'working');
  host.publishRelease(fakeRelease('0.1.0'));
  host.publishRelease(fakeRelease('0.2.0', { protocol: 2, sha512: wrongHash }));

  const { page } = await launch();
  const card = page.getByRole('region', { name: 'Update' });
  await expect(card).toContainText('Primum 0.2.0 is ready');
  await expect(card).toContainText('This update stops all agents.');
  await expect(card.getByRole('button', { name: 'Update when agents are idle' })).toBeVisible();
  await card.getByRole('button', { name: 'Stop all agents and update' }).click();
  await expect(card.getByRole('alert')).toContainText('did not match its SHA-512 hash, so Primum deleted it and did not install.');
  expect(await sandbox.status(thread)).toBe('working');

  host.publishRelease(fakeRelease('0.3.0', { protocol: 2 }));
  await expect(card).toContainText('Primum 0.3.0 is ready');
  await expect(card.getByRole('alert')).toHaveCount(0);
  await card.getByRole('button', { name: 'Update when agents are idle' }).click();
  await expect(card).toContainText('It waits until no Agent works, then stops them and installs.');
  await expect(card.getByRole('button', { name: 'Update when agents are idle' })).toHaveCount(0);
  expect(await sandbox.status(thread)).toBe('working');
});

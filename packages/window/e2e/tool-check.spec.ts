import type { Sandbox } from '../../server/test/harness.ts';
import { installFakeGitHost } from '../../server/src/modules/fake-git-host.ts';
import { installOldAgent, releaseTool } from '../../server/src/modules/fake-tools.ts';
import { expect, makeFirstLaunch, test, type Primum } from './fixtures.ts';

// Every test here controls the release host's CLI (missing or the fake), and the primum row
// reads a test key that does not exist, never the user's own PATH.
function isolate(sandbox: Sandbox) {
  sandbox.env['PRIMUM_TEST_USER_PATH_KEY'] = `HKCU\\Software\\Primum test ${Math.random().toString(36).slice(2)}`;
  return installFakeGitHost(sandbox);
}

const toolRow = (primum: Primum, name: string) => primum.main.getByRole('region', { name, exact: true });

// The parts of the Tool check that stick out of their box, or that overlap a neighbour in their row.
function overflowing(primum: Primum): Promise<string[]> {
  return primum.main.locator('.tool-body').evaluate((body) => {
    const found: string[] = [];
    const inside = (inner: DOMRect, outer: DOMRect) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
    for (const row of body.querySelectorAll<HTMLElement>('.tool-row, .tool-changes')) {
      const box = row.getBoundingClientRect();
      if (!inside(box, body.getBoundingClientRect())) found.push(`${row.ariaLabel}: the row`);
      const parts = [...row.querySelectorAll<HTMLElement>('.tool-head > *, .tool-cmd > *, .tool-hint, li')];
      for (const part of parts) if (!inside(part.getBoundingClientRect(), box)) found.push(`${row.ariaLabel}: ${part.textContent}`);
      const head = [...row.querySelectorAll<HTMLElement>('.tool-head > :not(.grow)')].map((part) => part.getBoundingClientRect());
      head.forEach((one, at) =>
        head.slice(at + 1).forEach((other) => {
          const apart = one.right <= other.left + 0.5 || other.right <= one.left + 0.5 || one.bottom <= other.top + 0.5 || other.bottom <= one.top + 0.5;
          if (!apart) found.push(`${row.ariaLabel}: overlap in its head`);
        }),
      );
    }
    return found;
  });
}

async function startThread(primum: Primum, title: string): Promise<void> {
  await primum.sidebar.getByRole('button', { name: 'New thread in app' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'New thread' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill(title);
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('fake');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(dialog).toHaveCount(0);
}

test('the first launch opens the Tool check by itself; a missing tool shows its install command, which Copy puts on the clipboard; nothing is blocked', async ({
  sandbox,
  launch,
}) => {
  const host = isolate(sandbox);
  Object.assign(sandbox.env, host.envWithoutCli());
  // As in every window test with a Thread, the server starts first, here as the first one.
  makeFirstLaunch(sandbox);
  await sandbox.startServer();

  const primum = await launch();
  await expect(primum.main.getByRole('heading', { name: 'Tool check' })).toBeVisible();
  const row = toolRow(primum, releaseTool.name);
  await expect(row).toContainText('Missing');
  // Windows and macOS have an install command for it.
  const install = releaseTool.command ?? '';
  expect(install).not.toBe('');
  await expect(row.locator('code')).toHaveText(install);
  await row.getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => primum.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(install);
  await expect(primum.main.getByRole('region', { name: 'What Primum changes on this machine' })).toContainText('docs/getting-started.md');
  for (const width of [800, 1280]) {
    await primum.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size, 800), width);
    await expect.poll(() => primum.page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(width);
    expect(await overflowing(primum), `at ${width} px`).toEqual([]);
  }

  // Add project and a Thread work while the Tool check shows.
  const clone = sandbox.clone('app');
  await primum.pickNext(clone);
  await primum.bar.getByRole('button', { name: 'Add project' }).click();
  await expect(primum.bar.getByRole('button', { name: 'app', exact: true })).toBeVisible();
  await startThread(primum, 'Count up');
  await expect(primum.main.getByRole('region', { name: 'Terminal view' })).toContainText('fake agent started session');
});

test('the Tool check opens at the first launch only: a second window on the same server does not open it', async ({ sandbox, launch }) => {
  isolate(sandbox);
  makeFirstLaunch(sandbox);
  await sandbox.startServer();

  const first = await launch();
  await expect(first.main.getByRole('heading', { name: 'Tool check' })).toBeVisible();
  await first.app.close();

  const second = await launch();
  await expect(second.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  await expect(second.main.getByRole('heading', { name: 'Tool check' })).toHaveCount(0);
});

test('an Agent older than Primum runs shows red with its update command, and New thread shows it as an option it cannot pick, with the reason', async ({ sandbox, launch }) => {
  isolate(sandbox);
  const old = installOldAgent(sandbox);
  await sandbox.startServer();
  await sandbox.primum(['project', 'add', sandbox.clone('app')]);

  const primum = await launch();
  await primum.page.getByRole('button', { name: 'Command palette' }).click();
  await primum.page.getByRole('dialog', { name: 'Command palette' }).getByRole('option', { name: /^Tool check/ }).click();
  const row = toolRow(primum, old.name);
  await expect(row).toContainText('Too old');
  await expect(row.locator('.chip')).toHaveClass(/bad/);
  await expect(row.locator('code')).toHaveText(old.update);
  await expect(row).toContainText('this one is 1.14.0');

  await primum.sidebar.getByRole('button', { name: 'New thread in app' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'New thread' });
  await expect(dialog.getByRole('option', { name: 'Fake agent', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('option', { name: `${old.name} (too old)`, exact: true })).toBeDisabled();
  await expect(dialog).toContainText('this one is 1.14.0');
  await expect(dialog.getByRole('combobox', { name: 'Agent' })).not.toHaveValue(old.id);
});

test('a signed-out tool shows Sign in, which opens its own sign-in in a terminal under the row; Close hides it', async ({ sandbox, launch }) => {
  const host = isolate(sandbox);
  host.set({ signedIn: false });

  const primum = await launch({ firstLaunch: true });
  const row = toolRow(primum, releaseTool.name);
  await expect(row).toContainText('Signed out');
  await row.getByRole('button', { name: 'Sign in' }).click();
  const terminal = row.getByRole('region', { name: `Sign-in terminal of ${releaseTool.id}` });
  await expect(terminal).toContainText(`fake ${releaseTool.id}: auth login`);
  // The fake asks only with prompts on, as a real sign-in needs.
  await expect(terminal).toContainText('press Enter to sign in');

  await terminal.click();
  await primum.page.keyboard.press('Enter');
  await expect(terminal).toContainText('signed in');
  await row.getByRole('button', { name: 'Check again' }).click();
  await expect(row).toContainText('Ready');

  await row.getByRole('button', { name: 'Close' }).click();
  await expect(terminal).toHaveCount(0);
});

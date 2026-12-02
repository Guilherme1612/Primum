import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Primum } from './fixtures.ts';

test('Add project adds the folder picked in the dialog, and a folder that is not a clone shows the refusal', async ({ sandbox, launch }) => {
  const primum = await launch();
  await expect(primum.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();

  const plain = join(sandbox.repos, 'plain folder');
  mkdirSync(plain);
  await primum.pickNext(plain);
  await primum.bar.getByRole('button', { name: 'Add project' }).click();
  await expect(primum.page.getByRole('alert')).toContainText(`${plain} is not a git clone.`);

  const clone = sandbox.clone('shop app');
  await primum.pickNext(clone);
  await primum.bar.getByRole('button', { name: 'Add project' }).click();
  await expect(primum.bar.getByRole('button', { name: 'shop app', exact: true })).toBeVisible();
  await expect(primum.page.getByRole('alert')).toHaveCount(0);
  expect(await primum.groupNames()).toEqual(['Pinned', 'shop app']);

  expect((await sandbox.primum(['project', 'list'])).stdout).toMatch(/^shop app /m);
  expect(clicks(sandbox.logLines())).toEqual([
    { command: 'project add', by: 'click', result: 'refused' },
    { command: 'project add', by: 'click', result: 'ok' },
  ]);
});

test('rename, pin, move and icon in the project bar each run their Command', async ({ sandbox, launch }) => {
  const primum = await launch();
  await expect(primum.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  for (const name of ['alpha', 'beta', 'gamma']) await sandbox.primum(['project', 'add', sandbox.clone(name)]);
  await expect.poll(primum.barNames).toEqual(['alpha', 'beta', 'gamma']);

  await (await menuOf(primum, 'alpha')).getByRole('menuitem', { name: 'Rename…' }).click();
  const dialog = primum.page.getByRole('dialog', { name: 'Rename project' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Shop');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(primum.barNames).toEqual(['Shop', 'beta', 'gamma']);
  expect(await primum.groupNames()).toEqual(['Pinned', 'Shop', 'beta', 'gamma']);

  await (await menuOf(primum, 'beta')).getByRole('menuitem', { name: 'Rename…' }).click();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Shop');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('There is already a Project named Shop.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await (await menuOf(primum, 'gamma')).getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expect.poll(primum.barNames).toEqual(['gamma', 'Shop', 'beta']);
  expect(await primum.groupNames()).toEqual(['Pinned', 'gamma', 'Shop', 'beta']);
  await expect(primum.sidebar.getByRole('region', { name: 'gamma' }).getByLabel('Pinned')).toBeVisible();

  const betaMenu = await menuOf(primum, 'beta');
  await expect(betaMenu.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
  await betaMenu.getByRole('menuitem', { name: 'Move up' }).click();
  await expect.poll(primum.barNames).toEqual(['gamma', 'beta', 'Shop']);
  expect(await primum.groupNames()).toEqual(['Pinned', 'gamma', 'beta', 'Shop']);

  await (await menuOf(primum, 'beta')).getByRole('menuitemradio', { name: 'rocket' }).click();
  await expect(primum.bar.getByRole('button', { name: 'beta', exact: true }).locator('[data-icon]')).toHaveAttribute('data-icon', 'rocket');
  await expect(primum.sidebar.getByRole('region', { name: 'beta' }).locator('[data-icon]')).toHaveAttribute('data-icon', 'rocket');
  await expect((await menuOf(primum, 'beta')).getByRole('menuitemradio', { name: 'rocket' })).toHaveAttribute('aria-checked', 'true');
  await primum.page.keyboard.press('Escape');
  await expect(primum.page.getByRole('menu')).toHaveCount(0);

  const listed = (await sandbox.primum(['project', 'list'])).stdout.split('\n').slice(1, -1);
  expect(listed.map((row) => row.split(/ {2,}/).slice(0, 3))).toEqual([
    ['gamma', 'yes', 'hex'],
    ['beta', '-', 'rocket'],
    ['Shop', '-', 'hex'],
  ]);
  expect(clicks(sandbox.logLines())).toEqual([
    { command: 'project rename', by: 'click', result: 'ok' },
    { command: 'project rename', by: 'click', result: 'refused' },
    { command: 'project pin', by: 'click', result: 'ok' },
    { command: 'project move', by: 'click', result: 'ok' },
    { command: 'project icon', by: 'click', result: 'ok' },
  ]);
});

test('the window joins a running server, shows a project added by `primum project add` without a reload, and closing it leaves the server running', async ({ sandbox, launch }) => {
  const server = await sandbox.startServer();
  const primum = await launch();
  await expect(primum.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  await primum.page.evaluate(() => {
    (window as unknown as { kept: string }).kept = 'this page';
  });

  expect((await sandbox.primum(['project', 'add', sandbox.clone('from the terminal')])).exitCode).toBe(0);
  await expect(primum.bar.getByRole('button', { name: 'from the terminal' })).toBeVisible();
  expect(await primum.groupNames()).toEqual(['Pinned', 'from the terminal']);
  expect(await primum.page.evaluate(() => (window as unknown as { kept?: string }).kept)).toBe('this page');

  await sandbox.primum(['project', 'rename', 'from the terminal', 'Renamed']);
  await expect.poll(primum.barNames).toEqual(['Renamed']);

  expect(JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')).pid).toBe(server.pid);
  await primum.app.close();
  expect(server.exitCode).toBeNull();
  expect((await sandbox.primum(['project', 'list'])).stdout).toMatch(/^Renamed /m);
});

for (const width of [800, 1600]) {
  test(`at ${width} px wide, the project bar, the sidebar and the main area do not overlap and stay inside the window`, async ({ sandbox, launch }) => {
    const primum = await launch();
    await expect(primum.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
    for (const name of ['alpha', 'a project with a very long name that does not fit in the sidebar', 'gamma']) {
      await sandbox.primum(['project', 'add', sandbox.clone(name)]);
    }
    await sandbox.primum(['project', 'pin', 'gamma']);
    await expect.poll(primum.barNames).toHaveLength(3);

    await primum.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(size, 700), width);
    await expect.poll(() => primum.page.evaluate(() => window.innerWidth)).toBe(width);

    const boxes = await Promise.all([primum.bar, primum.sidebar, primum.main].map(async (part) => (await part.boundingBox())!));
    for (const box of boxes) {
      expect(box.width).toBeGreaterThan(0);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(700);
    }
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
        expect(overlap).toBe(false);
      }
    }
    const longName = primum.sidebar.getByRole('heading', { name: /very long name/ });
    const nameBox = (await longName.boundingBox())!;
    expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(boxes[1]!.x + boxes[1]!.width);
    expect(await primum.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await primum.page.screenshot({ path: test.info().outputPath(`window-${width}.png`) });
  });
}

async function menuOf(primum: Primum, project: string) {
  await primum.bar.getByRole('button', { name: project, exact: true }).click();
  const menu = primum.page.getByRole('menu', { name: `${project} actions` });
  await expect(menu).toBeVisible();
  return menu;
}

function clicks(lines: Record<string, unknown>[]) {
  return lines
    .filter((line) => line['event'] === 'command' && line['by'] === 'click')
    .map(({ command, by, result }) => ({ command, by, result }));
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logDay } from '../../server/src/log.ts';
import { readZip } from '../../server/test/zip-read.ts';
import { expect, test, type Primum } from './fixtures.ts';

type Opened = { opened: string[] };

// The file manager does not open in a test: the main process records each call instead.
async function stubShell(primum: Primum): Promise<() => Promise<string[]>> {
  await primum.app.evaluate(({ shell }) => {
    const record = globalThis as unknown as Opened;
    record.opened = [];
    shell.showItemInFolder = (path) => void record.opened.push(`show ${path}`);
    shell.openPath = async (path) => {
      record.opened.push(`open ${path}`);
      return '';
    };
  });
  return () => primum.app.evaluate(() => (globalThis as unknown as Opened).opened);
}

function windowLog(home: string): Record<string, unknown>[] {
  const file = join(home, 'logs', `window-${logDay(Date.now())}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function fromPalette(primum: Primum, label: string): Promise<void> {
  await primum.page.getByRole('button', { name: 'Command palette' }).click();
  const palette = primum.page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('textbox', { name: 'Command' }).fill(label);
  await palette.getByRole('option', { name: new RegExp(label) }).click();
}

test('Save diagnostics writes the bundle, with crash dumps only when ticked, and Open logs folder opens the logs', async ({ sandbox, launch }) => {
  sandbox.env['PRIMUM_TEST_SAMPLE_MS'] = '300';
  const dumps = join(sandbox.home, 'logs', 'crashes', 'reports');
  mkdirSync(dumps, { recursive: true });
  writeFileSync(join(dumps, 'earlier.dmp'), 'dump bytes');
  const primum = await launch();
  await expect(primum.main.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
  const opened = await stubShell(primum);

  // The window logs its start-up time once the sidebar shows, and its memory and CPU on the test clock.
  await expect.poll(() => windowLog(sandbox.home).map((entry) => entry['event'])).toEqual(expect.arrayContaining(['window-start', 'resources']));
  const started = windowLog(sandbox.home).filter((entry) => entry['event'] === 'window-start');
  expect(started).toEqual([expect.objectContaining({ ms: expect.any(Number), joined: false })]);

  await fromPalette(primum, 'Save diagnostics');
  const dialog = primum.page.getByRole('dialog', { name: 'Save diagnostics' });
  const warning = dialog.getByRole('note', { name: 'Crash dump warning' });
  await expect(warning).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: 'Add crash dumps' }).check();
  await expect(warning).toContainText('It can hold text that was on the screen');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  const [shown] = await opened();
  const path = shown?.replace(/^show /, '') ?? '';
  expect(dirname(path)).toBe(join(sandbox.repos, 'Downloads'));
  const bundle = readZip(readFileSync(path));
  expect(bundle.get('crashes/reports/earlier.dmp')?.toString('utf8')).toBe('dump bytes');
  expect([...bundle.keys()]).toEqual(expect.arrayContaining([`logs/window-${logDay(Date.now())}.jsonl`, 'versions.json']));

  // Unticked, the next bundle holds no crash dump.
  await fromPalette(primum, 'Save diagnostics');
  await expect(dialog.getByRole('checkbox', { name: 'Add crash dumps' })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await opened()).length).toBe(2);
  const second = (await opened())[1]?.replace(/^show /, '') ?? '';
  expect(second).not.toBe(path);
  expect([...readZip(readFileSync(second)).keys()].filter((name) => name.startsWith('crashes/'))).toEqual([]);

  await fromPalette(primum, 'Open logs folder');
  await expect.poll(opened).toEqual([`show ${path}`, `show ${second}`, `open ${join(sandbox.home, 'logs')}`]);
  await expect(primum.page.getByRole('alert')).toHaveCount(0);
});

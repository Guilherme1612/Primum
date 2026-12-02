import { _electron as electron, test as base, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeSandbox, type Sandbox } from '../../server/test/harness.ts';

const windowFolder = join(import.meta.dirname, '..');

export type Primum = {
  app: ElectronApplication;
  page: Page;
  bar: Locator;
  sidebar: Locator;
  main: Locator;
  barNames(): Promise<string[]>;
  groupNames(): Promise<string[]>;
  pickNext(folder: string): Promise<void>;
};

export const test = base.extend<{ sandbox: Sandbox; launch: () => Promise<Primum> }>({
  sandbox: async ({}, use) => {
    const sandbox = makeSandbox();
    await use(sandbox);
    await stopServerOf(sandbox.home);
    await sandbox.cleanUp();
  },
  launch: async ({ sandbox }, use) => {
    const apps: Launched[] = [];
    await use(async () => {
      const app = await electron.launch({ args: [windowFolder], env: sandbox.env as Record<string, string> });
      apps.push({ app, electronProcess: app.process() });
      const page = await app.firstWindow();
      const bar = page.getByRole('navigation', { name: 'Projects' });
      const sidebar = page.getByRole('complementary', { name: 'Threads' });
      return {
        app,
        page,
        bar,
        sidebar,
        main: page.getByRole('main'),
        barNames: () =>
          bar.getByRole('button').evaluateAll((buttons) =>
            buttons.map((button) => button.getAttribute('aria-label') ?? '').filter((name) => !['Add project', 'Stop all agents and quit'].includes(name)),
          ),
        groupNames: () => sidebar.getByRole('heading').allTextContents(),
        pickNext: (folder) =>
          app.evaluate(({ dialog }, picked) => {
            dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as unknown as typeof dialog.showOpenDialog;
          }, folder),
      };
    });
    for (const launched of apps) await closeApp(launched, sandbox.home);
  },
});

export { expect };

// A test can close the app itself, and Playwright forgets its process then, so the fixture keeps it.
type Launched = { app: ElectronApplication; electronProcess: ChildProcess };

// On Windows a child process inherits every inheritable handle, so the server that the window
// starts holds the stdio pipes Playwright gave to Electron, and `close` waits on them until the
// server stops. So: quit Electron, wait for it to exit, stop the server, then let `close` finish.
async function closeApp({ app, electronProcess }: Launched, home: string): Promise<void> {
  const exited = electronProcess.exitCode === null ? once(electronProcess, 'exit') : Promise.resolve();
  const closing = app.close().catch(() => {});
  await exited;
  await stopServerOf(home);
  await closing;
}

async function stopServerOf(home: string): Promise<void> {
  const pid = runFilePid(home) ?? (await sleep(3000), runFilePid(home));
  if (pid === undefined) return;
  try {
    process.kill(pid);
  } catch {
    return;
  }
  for (let tries = 0; tries < 100 && isAlive(pid); tries += 1) await sleep(100);
}

function runFilePid(home: string): number | undefined {
  try {
    return JSON.parse(readFileSync(join(home, 'run.json'), 'utf8')).pid;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

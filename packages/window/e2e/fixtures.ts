import { _electron as electron, test as base, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeSandbox, type Sandbox } from '../../server/test/harness.ts';

const windowFolder = join(import.meta.dirname, '..');
const firstLaunchMarker = 'first-launch-done';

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

// `firstLaunch`: the window starts as on the first launch in its Primum folder, so it opens
// the Tool check. Otherwise the Primum folder holds the first-launch marker.
export type LaunchOptions = { firstLaunch?: boolean };

// Makes the next server that starts in this sandbox the first one, so the window opens the
// Tool check. A test that starts the server before the window calls this first.
export function makeFirstLaunch(sandbox: Sandbox): void {
  rmSync(join(sandbox.home, firstLaunchMarker), { force: true });
}

export const test = base.extend<{ sandbox: Sandbox; launch: (options?: LaunchOptions) => Promise<Primum> }>({
  sandbox: async ({}, use, testInfo) => {
    const sandbox = makeSandbox();
    // A test may start the server before the window, and the server reads the marker at its start.
    writeFileSync(join(sandbox.home, firstLaunchMarker), '');
    await use(sandbox);
    try {
      if (testInfo.status !== testInfo.expectedStatus) keepHome(sandbox.home, testInfo.outputPath('primum-home'));
    } finally {
      await sandbox.cleanUp();
    }
  },
  launch: async ({ sandbox }, use, testInfo) => {
    const apps: Launched[] = [];
    // An Electron that exits on its own tells how by its exit code: 0 is a quit, 1 a kill
    // from outside (TerminateProcess), another code a crash.
    const exits: string[] = [];
    await use(async (options = {}) => {
      if (options.firstLaunch) makeFirstLaunch(sandbox);
      const app = await electron.launch({ args: [windowFolder], env: sandbox.env as Record<string, string> });
      const electronProcess = app.process();
      apps.push({ app, electronProcess });
      electronProcess.once('exit', (code, signal) => {
        exits.push(`${new Date().toISOString()} Electron ${electronProcess.pid} exited with code ${code}, signal ${signal}`);
      });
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
    if (testInfo.status !== testInfo.expectedStatus && exits.length > 0) {
      await testInfo.attach('electron-exit-before-teardown', { body: exits.join('\n'), contentType: 'text/plain' });
    }
    await closeApps(apps, sandbox.home);
  },
});

export { expect };

// A test can close the app itself, and Playwright forgets its process then, so the fixture keeps it.
type Launched = { app: ElectronApplication; electronProcess: ChildProcess };

// On Windows a child process inherits every inheritable handle, so the server that the window
// starts holds the stdio pipes Playwright gave to Electron, and `close` waits on them until the
// server stops. So: quit each Electron, wait for it to exit, stop the server, then let `close` finish.
// The server stops once: a killed server leaves its run file behind, and a second kill by the pid
// in it would hit whatever process Windows gave that pid to since.
async function closeApps(apps: Launched[], home: string): Promise<void> {
  if (apps.length === 0) return;
  const closings: Promise<void>[] = [];
  for (const { app, electronProcess } of apps) {
    const running = electronProcess.exitCode === null && electronProcess.signalCode === null;
    const exited = running ? once(electronProcess, 'exit') : Promise.resolve();
    closings.push(app.close().catch(() => {}));
    await exited;
  }
  await stopServerOf(home);
  await Promise.all(closings);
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

// What tells a failed test's story: the window, server and terminal host logs and the run files.
function keepHome(home: string, folder: string): void {
  for (const name of ['logs', 'run.json', 'terminal-host.json']) {
    if (existsSync(join(home, name))) cpSync(join(home, name), join(folder, name), { recursive: true });
  }
}

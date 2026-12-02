import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { installFakeGitHost, installLauncher, type FakeGitHost } from '../src/modules/fake-git-host.ts';
import { fakeRelease } from './fake-release.ts';
import { makeSandbox, stopProcess, type Sandbox } from './harness.ts';

let sandbox: Sandbox;
let host: FakeGitHost;

beforeEach(() => {
  sandbox = makeSandbox();
  host = installFakeGitHost(sandbox);
  sandbox.env['PRIMUM_TEST_VERSION'] = '0.1.0';
  sandbox.env['PRIMUM_TEST_UPDATE_MS'] = '200';
  sandbox.env['PRIMUM_TEST_UPDATE_WAIT_MS'] = '5000';
});

// An update starts servers that the sandbox did not start.
afterEach(async () => {
  const run = readRun();
  if (run !== undefined) {
    try {
      process.kill(run.pid);
    } catch {}
  }
  await sandbox.cleanUp();
});

const onWindows = process.platform === 'win32';
const wrongHash = Buffer.alloc(64).toString('base64');
const updates = () => join(sandbox.home, 'updates');
const installerOf = (version: string) => join(realpathSync.native(sandbox.home), 'updates', version, `Primum-Setup-${version}.exe`);

function readRun(): { pid: number; port: number; token: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { pid: number; port: number; token: string };
  } catch {
    return undefined;
  }
}

// The version of the server that answers now; undefined when none does.
async function answeringVersion(): Promise<string | undefined> {
  const run = readRun();
  if (run === undefined) return undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${run.port}/health`, { headers: { authorization: `Bearer ${run.token}` } });
    return ((await response.json()) as { version: string }).version;
  } catch {
    return undefined;
  }
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Waited in vain for ${what}.`);
    await sleep(100);
  }
}

const releaseViews = () => host.calls().filter(([group, sub]) => group === 'release' && sub === 'view').length;
const updateEvents = () => sandbox.logLines().filter((line) => line['event'] === 'update').map(({ step, version }) => ({ step, version }));

async function checksPass(count: number): Promise<void> {
  const seen = releaseViews();
  await until(() => releaseViews() >= seen + count, `${count} more checks`);
}

// Runs the fake installer in place of each installer; gives the runs it noted.
function useFakeInstaller(): () => string[][] {
  const folder = join(sandbox.repos, 'fake-installer');
  const program = join(folder, 'bin', onWindows ? 'fake-installer.exe' : 'fake-installer');
  installLauncher(program, join(import.meta.dirname, 'fake-installer.ts'), folder);
  writeFileSync(join(folder, 'installs.jsonl'), '');
  sandbox.env['PRIMUM_TEST_INSTALLER'] = program;
  return () =>
    readFileSync(join(folder, 'installs.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[]);
}

async function startAgent(): Promise<number> {
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Work on']);
  expect(started.exitCode).toBe(0);
  const id = Number(/Started the Thread (\d+) /.exec(started.stdout)?.[1]);
  await sandbox.waitForOutput(id, 'fake agent started session');
  return id;
}

describe('the check', () => {
  test('a release that starts to show makes the update card state appear after the next check, once per release', async () => {
    await sandbox.startServer();
    await checksPass(2);
    expect((await sandbox.snapshot()).update).toBeNull();

    host.publishRelease(fakeRelease('0.1.0'));
    await checksPass(2);
    expect((await sandbox.snapshot()).update).toBeNull();

    host.publishRelease(fakeRelease('0.2.0'));
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: false, step: 'ready', problem: null });

    await checksPass(5);
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: false, step: 'ready', problem: null });
    expect(updateEvents()).toEqual([{ step: 'found', version: '0.2.0' }]);

    host.publishRelease(fakeRelease('0.3.0'));
    await until(async () => (await sandbox.snapshot()).update?.version === '0.3.0', 'the next release');
    expect(updateEvents()).toEqual([{ step: 'found', version: '0.2.0' }, { step: 'found', version: '0.3.0' }]);
  });

  test('a signed-out host CLI and a tag that is not a plain version give no update and no error', async () => {
    host.publishRelease(fakeRelease('0.2.0'));
    host.set({ signedIn: false });
    await sandbox.startServer();
    await checksPass(2);
    expect((await sandbox.snapshot()).update).toBeNull();

    host.set({ signedIn: true });
    host.publishRelease({ ...fakeRelease('0.9.0'), tag: 'v0.9.0/../../escape' });
    await checksPass(3);
    expect((await sandbox.snapshot()).update).toBeNull();
    expect(existsSync(updates())).toBe(false);
    expect(updateEvents()).toEqual([]);
  });

  test('with no host CLI on the PATH, the check stays quiet', async () => {
    host.publishRelease(fakeRelease('0.2.0'));
    await sandbox.startServer(host.envWithoutCli());
    await until(() => sandbox.logLines().filter((line) => line['event'] === 'host-cli' && line['sub'] === 'release view').length >= 2, 'two checks');
    expect((await sandbox.snapshot()).update).toBeNull();
    expect(releaseViews()).toBe(0);
  });
});

describe.skipIf(!onWindows)('the install', () => {
  test('an installer that does not match its hash is refused and deleted, and no installer runs', async () => {
    const installs = useFakeInstaller();
    host.publishRelease(fakeRelease('0.1.0'));
    host.publishRelease(fakeRelease('0.2.0', { sha512: wrongHash }));
    await sandbox.startServer();
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');

    const ran = await sandbox.primum(['update', 'install']);
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr).toContain('The installer Primum-Setup-0.2.0.exe did not match its SHA-512 hash, so Primum deleted it and did not install.');
    expect(readdirSync(join(updates(), '0.2.0'))).toEqual(['latest.yml']);
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: false, step: 'ready', problem: expect.stringContaining('did not match its SHA-512 hash') });
    expect(installs()).toEqual([]);
    expect(await answeringVersion()).toBe('0.1.0');
  });

  test('a release file name that leads out of the updates folder is refused, and nothing is written outside it', async () => {
    useFakeInstaller();
    host.publishRelease(fakeRelease('0.2.0', { url: '../escape.exe' }));
    await sandbox.startServer();
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');

    const ran = await sandbox.primum(['update', 'install']);
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr).toContain('lists no .exe installer');
    expect(readdirSync(updates())).toEqual(['0.2.0']);
    expect(readdirSync(join(updates(), '0.2.0'))).toEqual(['latest.yml']);
  });

  test('a release with another terminal host protocol stops all agents: the install waits for --when-idle, then installs', async () => {
    const installs = useFakeInstaller();
    await sandbox.startServer();
    const thread = await startAgent();
    host.publishRelease(fakeRelease('0.1.0', { protocol: 1 }));
    host.publishRelease(fakeRelease('0.2.0', { protocol: 2 }));
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: true, step: 'ready', problem: null });

    const plain = await sandbox.primum(['update', 'install']);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain('This update stops all agents. Run it again with --when-idle');

    await sandbox.type(thread, 'work\r');
    await sandbox.waitForStatus(thread, 'working');
    const held = await sandbox.primum(['update', 'install', '--when-idle']);
    expect(held.exitCode).toBe(0);
    expect(held.stdout).toContain('Primum 0.2.0 waits until no Agent works');
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: true, step: 'held', problem: null });
    expect(updateEvents()).toContainEqual({ step: 'held-back', version: '0.2.0' });
    await sleep(1500);
    expect(installs()).toEqual([]);
    expect(await sandbox.status(thread)).toBe('working');

    await sandbox.type(thread, 'finish\r');
    await until(() => updateEvents().some(({ step }) => step === 'installed'), 'the installed step', 40_000);
    expect(await answeringVersion()).toBe('0.2.0');
    expect(installs()).toEqual([[join(realpathSync.native(sandbox.home), 'updates', '0.2.0', 'Primum-Setup-0.2.0.exe'), '--updated', '/S', '--force-run']]);
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(new RegExp(`^${thread} +app +fake +stopped `, 'm'));
    expect(existsSync(join(sandbox.home, 'updates', '0.1.0', 'Primum-Setup-0.1.0.exe'))).toBe(true);
  });

  test('when the new server does not answer, the previous installer runs again and the old version answers', async () => {
    const installs = useFakeInstaller();
    await sandbox.startServer();
    const thread = await startAgent();
    host.publishRelease(fakeRelease('0.1.0', { protocol: 1 }));
    host.publishRelease(fakeRelease('0.2.0', { protocol: 2, starts: 'nothing' }));
    await until(async () => (await sandbox.snapshot()).update?.stopsAgents === true, 'the update card state');

    const ran = await sandbox.primum(['update', 'install', '--stop-agents']);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain('Installing Primum 0.2.0.');
    await until(() => updateEvents().some(({ step }) => step === 'rolled-back'), 'the rolled-back step', 40_000);
    await until(async () => (await answeringVersion()) === '0.1.0', 'the previous version to answer');
    expect(updateEvents().filter(({ step }) => step !== 'found')).toEqual([{ step: 'rolled-back', version: '0.2.0' }]);
    expect(installs()).toEqual([
      [installerOf('0.2.0'), '--updated', '/S', '--force-run'],
      [installerOf('0.1.0'), '--updated', '/S', '--force-run'],
    ]);
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(new RegExp(`^${thread} +app +fake +stopped `, 'm'));
  });

  test('a new server of a newer store layout that is slow to start is ended before its store is put back, then the previous version answers', async () => {
    const installs = useFakeInstaller();
    await sandbox.startServer();
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    const layout = () => {
      const store = new DatabaseSync(join(sandbox.home, 'store.sqlite'), { readOnly: true });
      try {
        return { version: store.prepare('PRAGMA user_version').get(), newer: store.prepare("SELECT name FROM sqlite_master WHERE name = 'newer_layout'").all() };
      } finally {
        store.close();
      }
    };
    const before = layout();
    host.publishRelease(fakeRelease('0.1.0'));
    host.publishRelease(fakeRelease('0.2.0', { starts: 'slow-server' }));
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');

    const ran = await sandbox.primum(['update', 'install']);
    expect(ran.exitCode).toBe(0);
    await until(() => updateEvents().some(({ step }) => step === 'rolled-back'), 'the rolled-back step', 50_000);
    await until(async () => (await answeringVersion()) === '0.1.0', 'the previous version to answer');
    expect(updateEvents().filter(({ step }) => step !== 'found')).toEqual([{ step: 'rolled-back', version: '0.2.0' }]);
    expect(installs().map(([file]) => file)).toEqual([installerOf('0.2.0'), installerOf('0.1.0')]);
    expect(layout()).toEqual({ ...before, newer: [] });
    expect(readdirSync(updates()).filter((name) => name.startsWith('store-layout-') || name === 'pending.json')).toEqual([]);
    expect((await sandbox.primum(['project', 'list'])).stdout).toContain('app');
  }, 90_000);

  test('with no installer of the running version to go back to, the install is refused and no installer runs', async () => {
    const installs = useFakeInstaller();
    host.publishRelease(fakeRelease('0.2.0'));
    await sandbox.startServer();
    await until(async () => (await sandbox.snapshot()).update !== null, 'the update card state');

    const ran = await sandbox.primum(['update', 'install']);
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr).toContain('Primum could not get the installer of its own version 0.1.0');
    expect((await sandbox.snapshot()).update).toEqual({ version: '0.2.0', stopsAgents: false, step: 'ready', problem: expect.stringContaining('could not get the installer of its own version 0.1.0') });
    expect(installs()).toEqual([]);
    expect(existsSync(join(updates(), 'pending.json'))).toBe(false);
    expect(await answeringVersion()).toBe('0.1.0');
  });
});

// Layout 8 is the store before Threads could be pinned.
test('a store of an older layout is copied before the server changes it', async () => {
  const first = await sandbox.startServer();
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
  await stopProcess(first);
  const older = new DatabaseSync(join(sandbox.home, 'store.sqlite'));
  older.exec('ALTER TABLE threads DROP COLUMN pinned; PRAGMA user_version = 8;');
  older.close();

  await sandbox.startServer();
  const copy = new DatabaseSync(join(updates(), 'store-layout-8.sqlite'), { readOnly: true });
  expect(copy.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
  expect(copy.prepare('SELECT name FROM projects').all()).toEqual([{ name: 'app' }]);
  copy.close();
  expect((await sandbox.primum(['thread', 'list'])).exitCode).toBe(0);
});

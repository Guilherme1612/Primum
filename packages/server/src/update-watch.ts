import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { primumHome } from './home.ts';
import { openLog } from './log.ts';
import { claimRunFile, readRunFile, releaseRunFile } from './run-file.ts';
import { storeCopyPath } from './store.ts';
import { alive } from './terminal-host.ts';
import { installerRun, pendingFile, updatesFolder, type Pending } from './update.ts';
import { parseVersion } from './version.ts';

// The update watcher. The server that starts an update cannot watch it, as the installer
// replaces that server; this process runs apart. It waits for the old server to end, runs
// the installer, and when the new server does not answer, runs the previous installer again.

const oldServerMs = 30_000;
const installerMs = 10 * 60_000;
const answerMs = 60_000;
const homeMs = 5 * 60_000;
const pollMs = 250;

const home = primumHome();
const log = openLog(home, 'server');
const folder = updatesFolder(home);
const pending = readPending(join(folder, pendingFile));
if (pending !== undefined) await watch(pending).catch(() => log.write({ event: 'update', step: 'failed', version: pending.to }));
rmSync(join(folder, pendingFile), { force: true });

async function watch({ from, to, installer, previous, serverPid, layout }: Pending): Promise<void> {
  await end(serverPid, oldServerMs);
  const started = Date.now();
  await runInstaller(installer);
  if (await answers(to)) {
    log.write({ event: 'update', step: 'installed', version: to });
    for (const name of readdirSync(folder)) {
      if (parseVersion(name) !== undefined && name !== from && name !== to) rmSync(join(folder, name), { recursive: true, force: true });
    }
    rmSync(storeCopyPath(home, layout), { force: true });
    return;
  }
  if (!(await takeHome(started))) {
    log.write({ event: 'update', step: 'failed', version: to });
    return;
  }
  try {
    const copy = storeCopyPath(home, layout);
    if (existsSync(copy)) {
      copyFileSync(copy, join(home, 'store.sqlite'));
      for (const extra of ['-wal', '-shm']) rmSync(join(home, `store.sqlite${extra}`), { force: true });
      rmSync(copy, { force: true });
    }
  } finally {
    releaseRunFile('run.json');
  }
  await runInstaller(previous);
  log.write({ event: 'update', step: 'rolled-back', version: to });
}

// A new server that is still starting holds the home and the store before its run file names
// it, so it is ended only once that file does. True leaves the home held until
// `releaseRunFile`; false when a process still holds it after `homeMs`.
async function takeHome(since: number): Promise<boolean> {
  const deadline = Date.now() + homeMs;
  while (!claimRunFile(home, 'run.json')) {
    if (Date.now() > deadline) return false;
    const run = readRunFile(home);
    if (run !== undefined && Date.parse(run.startedAt) >= since) await end(run.pid, 0);
    await pause();
  }
  return true;
}

function readPending(path: string): Pending | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { from, to, installer, previous, serverPid, layout } = value as Record<string, unknown>;
  const [fromVersion, toVersion] = [parseVersion(from), parseVersion(to)];
  if (fromVersion === undefined || toVersion === undefined || typeof installer !== 'string') return undefined;
  if (typeof previous !== 'string' || typeof serverPid !== 'number' || typeof layout !== 'number') return undefined;
  return { from: fromVersion, to: toVersion, installer, previous, serverPid, layout };
}

// Waits up to `ms` for the process to end, then ends it.
async function end(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await pause();
  try {
    process.kill(pid);
  } catch {
    return;
  }
  while (alive(pid)) await pause();
}

// It waits for the installer's exit, not for its output to close: the Primum that the
// installer starts can hold on to that output.
function runInstaller(file: string): Promise<void> {
  const run = installerRun(file);
  if (run === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn(run.program, run.args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => child.kill(), installerMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', done);
    child.once('error', done);
  });
}

async function answers(version: string): Promise<boolean> {
  const test = Number(process.env['PRIMUM_TEST_UPDATE_WAIT_MS']);
  const wait = process.env['PRIMUM_TEST_MODULES'] === '1' && Number.isInteger(test) && test > 0 ? test : answerMs;
  const deadline = Date.now() + wait;
  while (Date.now() < deadline) {
    const run = readRunFile(home);
    if (run !== undefined) {
      try {
        const response = await fetch(`http://127.0.0.1:${run.port}/health`, {
          headers: { authorization: `Bearer ${run.token}` },
          signal: AbortSignal.timeout(1000),
        });
        const health: unknown = await response.json();
        if (typeof health === 'object' && health !== null && 'version' in health && health.version === version) return true;
      } catch {}
    }
    await pause();
  }
  return false;
}

function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, pollMs));
}

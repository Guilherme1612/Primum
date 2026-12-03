import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { restrictToUser } from './home.ts';

export type RunFile = { version: 1; pid: number; port: number; token: string; startedAt: string };

export type RunFileName = 'run.json' | 'terminal-host.json';

const claims = new Map<RunFileName, DatabaseSync>();

// Makes this process the only one that may write the run file `name` in this home, for as
// long as it runs: false when another process holds it. The claim is a lock on a file,
// which the system lets go when the process ends, also on a crash.
export function claimRunFile(home: string, name: RunFileName): boolean {
  const lock = new DatabaseSync(join(home, name.replace(/\.json$/, '.lock')));
  try {
    lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
  } catch (error) {
    lock.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === sqliteBusy) return false;
    throw error;
  }
  claims.set(name, lock);
  return true;
}

export function releaseRunFile(name: RunFileName): void {
  claims.get(name)?.close();
  claims.delete(name);
}

const sqliteBusy = 5;

export function readRunFile(home: string, name: RunFileName = 'run.json'): RunFile | undefined {
  const read = readRunFileOrUnreadable(home, name);
  return typeof read === 'object' ? read : undefined;
}

// 'none' when there is no run file or it holds no run; 'unreadable' when it is there but
// cannot be read now, as while another program holds it, so its process may well run.
export function readRunFileOrUnreadable(home: string, name: RunFileName): RunFile | 'none' | 'unreadable' {
  let text: string;
  try {
    text = readFileSync(join(home, name), 'utf8');
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'none' : 'unreadable';
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'none';
  }
  if (typeof value !== 'object' || value === null) return 'none';
  const { version, pid, port, token, startedAt } = value as Record<string, unknown>;
  if (version !== 1 || typeof pid !== 'number' || typeof port !== 'number') return 'none';
  if (typeof token !== 'string' || typeof startedAt !== 'string') return 'none';
  return { version, pid, port, token, startedAt };
}

export function writeRunFile(home: string, run: RunFile, name: RunFileName = 'run.json'): void {
  const temp = join(home, `${name}.${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify(run), { mode: 0o600 });
  restrictToUser(temp);
  for (let tries = 1; ; tries++) {
    try {
      renameSync(temp, join(home, name));
      return;
    } catch (error) {
      // Windows refuses a rename over a file that another process has open, and other
      // processes read the run file while they wait for it. A read holds it for a moment.
      if (tries === renameTries || !(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
      Atomics.wait(renamePause, 0, 0, renamePauseMs);
    }
  }
}

export const renameTries = 50;
export const renamePauseMs = 10;
const renamePause = new Int32Array(new SharedArrayBuffer(4));

export function removeRunFileIfOurs(home: string, token: string, name: RunFileName = 'run.json'): void {
  if (readRunFile(home, name)?.token === token) rmSync(join(home, name), { force: true });
}

export async function answersHealth(run: RunFile): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${run.port}/health`, {
      headers: { authorization: `Bearer ${run.token}` },
      signal: AbortSignal.timeout(1000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

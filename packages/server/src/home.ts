import { execFileSync } from 'node:child_process';
import { chmodSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function primumHome(): string {
  const fromEnv = process.env['PRIMUM_HOME'];
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.primum');
}

export function restrictToUser(path: string): void {
  const isFolder = statSync(path).isDirectory();
  if (process.platform !== 'win32') {
    chmodSync(path, isFolder ? 0o700 : 0o600);
    return;
  }
  const grant = isFolder ? `*${currentUserSid()}:(OI)(CI)F` : `*${currentUserSid()}:F`;
  // Where the parent passes no rights down, a new file gets the creator's rights (SYSTEM,
  // Administrators, the user) as its own, and /inheritance:r keeps those. /reset drops them.
  execFileSync(windowsTool('icacls.exe'), [path, '/reset'], { windowsHide: true, stdio: 'ignore' });
  execFileSync(windowsTool('icacls.exe'), [path, '/inheritance:r', '/grant:r', grant], { windowsHide: true, stdio: 'ignore' });
}

// A user file is written whole beside itself and renamed over the old one, so a crash leaves
// the old file or the new one, never a cut one. It keeps the file's mode.
export function replaceFile(path: string, data: string | Uint8Array): void {
  const temp = `${path}.${process.pid}.tmp`;
  let mode = 0o666;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {}
  try {
    writeFileSync(temp, data, { mode });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// Git for Windows puts its own coreutils `whoami` on the PATH, ahead of System32.
export function windowsTool(exe: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', exe);
}

let userSid: string | undefined;

function currentUserSid(): string {
  if (userSid) return userSid;
  const csv = execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = csv.trim().split(',').at(-1)?.replaceAll('"', '');
  if (!sid?.startsWith('S-')) throw new Error('whoami did not give the user SID.');
  userSid = sid;
  return sid;
}

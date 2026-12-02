import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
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
  execFileSync(windowsTool('icacls.exe'), [path, '/inheritance:r', '/grant:r', grant], { windowsHide: true, stdio: 'ignore' });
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

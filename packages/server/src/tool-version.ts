import { execFile } from 'node:child_process';
import type { GitHostModule, HostStart } from './git-host-module.ts';
import { commandFor } from './launch.ts';

// A program that waits on the network or on a question must not hold up a Thread start or the
// Tool check; a cold npm shim on Windows takes several seconds before it prints.
const versionTimeoutMs = 20_000;

// The first version number a program prints for `args`, as `2.45.1` in `git version
// 2.45.1.windows.1`; null when it prints none, fails, or runs past the time limit.
export function readVersion(program: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<string | null> {
  const command = commandFor(program, args);
  if ('problem' in command) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      command.file,
      command.args,
      { env, timeout: versionTimeoutMs, windowsHide: true, windowsVerbatimArguments: command.verbatim, encoding: 'utf8' },
      (error, stdout) => resolve(error ? null : (/\d+\.\d+(?:\.\d+)?/.exec(stdout)?.[0] ?? null)),
    );
  });
}

// The version of a git host CLI that `start` runs.
export function hostVersion(module: GitHostModule, start: HostStart): Promise<string | null> {
  return readVersion(start.program, [...start.args, ...module.versionArgs], { ...process.env, ...module.env });
}

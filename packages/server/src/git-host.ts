import { execFile } from 'node:child_process';
import type { GitHostModule, HostResult, HostRun } from './git-host-module.ts';
import { gitIn, isRepoVar } from './git.ts';
import { findProgram } from './launch.ts';
import type { Deps } from './outcome.ts';
import type { Project } from './store.ts';

export type GitHost = { module: GitHostModule; repo: string };

// The module that claims the remote of a Project, by the URL as the repo config holds it or
// as git expands it (`insteadOf`); null when none does.
export async function gitHostOf(deps: Deps, { path, remote }: Pick<Project, 'path' | 'remote'>): Promise<GitHost | null> {
  const git = gitIn(deps, path);
  const urls: string[] = [];
  for (const args of [['config', '--get', `remote.${remote}.url`], ['remote', 'get-url', remote]] as const) {
    const found = await git.attempt(args);
    if (found.kind === 'ok') urls.push(found.stdout.trim());
  }
  for (const url of urls) {
    for (const module of deps.hosts) {
      const repo = module.claims(url);
      if (repo !== null) return { module, repo };
    }
  }
  return null;
}

const hostTimeoutMs = 120_000;

// `timeoutMs`: a download of a large file takes longer than a question.
export function hostRun({ log }: Pick<Deps, 'log'>, module: GitHostModule, cwd: string, timeoutMs = hostTimeoutMs): HostRun {
  const start = module.start(findProgram);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !isRepoVar(name))), ...module.env };
  return (words, args = [], input) => {
    const started = performance.now();
    const logged = (exit: number | null) => log.write({ event: 'host-cli', host: module.id, sub: words.join(' '), exit, ms: Math.round(performance.now() - started) });
    if (start === undefined) {
      logged(null);
      return Promise.resolve({ kind: 'missing' });
    }
    return new Promise<HostResult>((resolve) => {
      const child = execFile(
        start.program,
        [...start.args, ...words, ...args],
        { cwd, env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const exit = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          logged(exit);
          if (!error) resolve({ kind: 'ok', stdout });
          else if (error.code === 'ENOENT') resolve({ kind: 'missing' });
          else resolve({ kind: 'failed', exit, stderr: error.killed ? `${module.cli} did not finish in ${timeoutMs / 1000} s.` : stderr });
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(input ?? '');
    });
  };
}

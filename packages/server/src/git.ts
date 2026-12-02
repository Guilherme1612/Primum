import { execFile } from 'node:child_process';
import type { Log } from './log.ts';

export type GitResult =
  | { kind: 'ok'; stdout: string }
  | { kind: 'failed'; stderr: string }
  | { kind: 'missing' };

// The variables that tie git to one repo (`git rev-parse --local-env-vars`), as a git hook
// sets them. Inherited, they would point every git call at that repo, not at the folder it
// runs in.
const repoVars = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR',
  'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
]);

export function isRepoVar(name: string): boolean {
  return repoVars.has(name.toUpperCase());
}

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !isRepoVar(name))),
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
};
const defaultTimeoutMs = 30_000;

export function runGit(
  log: Log,
  cwd: string,
  args: readonly [string, ...string[]],
  timeoutMs = defaultTimeoutMs,
): Promise<GitResult> {
  const started = performance.now();
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: gitEnv, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exit = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        log.write({ event: 'git', sub: args[0], exit, ms: Math.round(performance.now() - started) });
        if (!error) resolve({ kind: 'ok', stdout });
        else if (error.code === 'ENOENT') resolve({ kind: 'missing' });
        else resolve({ kind: 'failed', stderr: error.killed ? `git did not finish in ${timeoutMs / 1000} s.` : stderr });
      },
    );
  });
}

// The first line that says what went wrong. git push and fetch first print `To <url>`
// or `From <url>`, so a `fatal:`, `error:` or ` ! [rejected]` line comes first.
export function firstErrorLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((text) => text.trim() !== '');
  const line = lines.find((text) => /^(fatal|error):|^\s*!/.test(text)) ?? lines[0];
  return line ? maskUrlCredentials(line.trim()) : '(git gave no error text)';
}

export function maskUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1');
}

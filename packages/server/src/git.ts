import { execFile } from 'node:child_process';
import { maskUrlCredentials, scrub, type Log } from './log.ts';
import { refuse, Stop, type Deps } from './outcome.ts';
import type { Project } from './store.ts';

type GitResult =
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

function runGit(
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
        const said = error && stderr.trim() !== '' ? { error: scrub(firstErrorLine(stderr)) } : {};
        log.write({ event: 'git', sub: args[0], exit, ms: Math.round(performance.now() - started), ...said });
        if (!error) resolve({ kind: 'ok', stdout });
        else if (error.code === 'ENOENT') resolve({ kind: 'missing' });
        else resolve({ kind: 'failed', stderr: error.killed ? `git did not finish in ${timeoutMs / 1000} s.` : stderr });
      },
    );
  });
}

export type Git = {
  // The output of a call that must work; a failure stops the Command.
  run(args: readonly [string, ...string[]], timeoutMs?: number): Promise<string>;
  // A call whose failure is an answer, such as `merge-base --is-ancestor`.
  attempt(args: readonly [string, ...string[]], timeoutMs?: number): Promise<Exclude<GitResult, { kind: 'missing' }>>;
};

export function gitIn({ log }: Deps, cwd: string): Git {
  async function attempt(args: readonly [string, ...string[]], timeoutMs?: number) {
    const result = await runGit(log, cwd, args, timeoutMs);
    if (result.kind === 'missing') throw new Stop({ result: 'failed', message: 'Primum could not run git. Install git, then run this again.' });
    return result;
  }
  return {
    attempt,
    async run(args, timeoutMs) {
      const result = await attempt(args, timeoutMs);
      if (result.kind === 'failed') throw new Stop({ result: 'failed', message: `git ${args[0]} failed: ${firstErrorLine(result.stderr)}` });
      return result.stdout;
    },
  };
}

export async function commitOf(git: Git, ref: string): Promise<string | null> {
  const found = await git.attempt(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return found.kind === 'ok' ? found.stdout.trim() : null;
}

export async function count(git: Git, args: readonly string[]): Promise<number> {
  return Number((await git.run(['rev-list', '--count', ...args])).trim());
}

export function shortRef(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, '');
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

// A branch as the remote has it when Primum knows that copy, else the local one.
export async function branchRef(git: Git, project: Project, branch: string): Promise<string | null> {
  const remote = `refs/remotes/${project.remote}/${branch}`;
  if (await commitOf(git, remote)) return remote;
  const local = `refs/heads/${branch}`;
  return (await commitOf(git, local)) ? local : null;
}

export async function checkBranchName(git: Git, name: string): Promise<void> {
  const checked = name.startsWith('-') ? undefined : await git.attempt(['check-ref-format', '--branch', name]);
  if (checked?.kind !== 'ok' || checked.stdout.trim() !== name) refuse(`${name} is not a valid branch name.`);
}

// The uncommitted changes of a worktree. `skipped` holds each nested worktree or repo
// (one an Agent made inside the Thread worktree, say), which a commit never stages: git
// lists an untracked folder that is its own repo as one entry that ends in `/`.
export type Changes = { files: { code: string; path: string }[]; skipped: string[] };

export async function changesOf(git: Git): Promise<Changes> {
  const listed = (await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
  const changes: Changes = { files: [], skipped: [] };
  for (let index = 0; index < listed.length; index++) {
    const entry = listed[index] ?? '';
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    // A rename or copy gives its old path as the next entry.
    if (code[0] === 'R' || code[0] === 'C') index++;
    if (code === '??' && path.endsWith('/')) changes.skipped.push(path);
    else changes.files.push({ code, path });
  }
  return changes;
}

// The first line that says what went wrong. git push and fetch first print `To <url>`
// or `From <url>`, so a `fatal:`, `error:` or ` ! [rejected]` line comes first.
export function firstErrorLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((text) => text.trim() !== '');
  const line = lines.find((text) => /^(fatal|error):|^\s*!/.test(text)) ?? lines[0];
  return line ? maskUrlCredentials(line.trim()) : '(git gave no error text)';
}

import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { firstErrorLine, runGit, type GitResult } from './git.ts';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import { gitMissing, isFolder } from './project.ts';
import type { Project, Store, Thread } from './store.ts';
import { findThread, isInside } from './thread.ts';

export class Stop extends Error {
  readonly outcome: Outcome;
  constructor(outcome: Outcome) {
    super('The step stopped.');
    this.outcome = outcome;
  }
}

export function refuse(message: string): never {
  throw new Stop({ result: 'refused', message });
}

export function stepped<P>(run: (params: P, deps: Deps) => Promise<Outcome>): (params: P, deps: Deps) => Promise<Outcome> {
  return async (params, deps) => {
    try {
      return await run(params, deps);
    } catch (error) {
      if (error instanceof Stop) return error.outcome;
      throw error;
    }
  };
}

export type Git = {
  // The output of a call that must work; a failure stops the step.
  run(args: readonly [string, ...string[]], timeoutMs?: number): Promise<string>;
  // A call whose failure is an answer, such as `merge-base --is-ancestor`.
  attempt(args: readonly [string, ...string[]], timeoutMs?: number): Promise<Exclude<GitResult, { kind: 'missing' }>>;
};

export function gitIn({ log }: Deps, cwd: string): Git {
  async function attempt(args: readonly [string, ...string[]], timeoutMs?: number) {
    const result = await runGit(log, cwd, args, timeoutMs);
    if (result.kind === 'missing') throw new Stop(gitMissing);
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

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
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

export type OnThread = { thread: Thread; project: Project; git: Git };

export function onThread(store: Store, deps: Deps, call: Call, thread: number | undefined): OnThread {
  const found = findThread(store, { ...call, ...(thread === undefined ? {} : { thread }) });
  if ('result' in found) throw new Stop(found);
  const project = store.projectById(found.projectId);
  if (!project) refuse(`The Project of the Thread ${found.id} is gone.`);
  if (!isFolder(found.worktree)) refuse(`The Thread worktree of the Thread ${found.id} is gone: ${found.worktree}`);
  return { thread: found, project, git: gitIn(deps, found.worktree) };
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

// Each symlink or junction on the way to a path of the worktree `root` (`a/b/c`) that points
// outside it, as its path. git writes through such a link on a discard, and stages what it
// points to on a commit.
export function outsideLinks(root: string, paths: readonly string[]): string[] {
  const checked = new Map<string, boolean>();
  for (const path of paths) {
    const parts = path.split('/').filter((part) => part !== '');
    for (let end = 1; end <= parts.length; end++) {
      const rel = parts.slice(0, end).join('/');
      if (!checked.has(rel)) checked.set(rel, pointsOutside(root, rel));
      if (checked.get(rel)) break;
    }
  }
  return [...checked].filter(([, outside]) => outside).map(([rel]) => rel);
}

// A link whose target is missing counts as outside: Primum cannot tell where it points.
export function pointsOutside(root: string, rel: string): boolean {
  const path = join(root, rel);
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    return !isInside(realpathSync.native(path), root);
  } catch {
    return true;
  }
}

export function refuseOutsideLinks(thread: Thread, links: readonly string[]): void {
  if (links.length === 0) return;
  refuse(
    [
      `The Thread worktree of the Thread ${thread.id} holds ${links.length === 1 ? 'a link that points' : 'links that point'} outside it: ${listed(links)}`,
      'git would write through it or take in what it points to, so Primum leaves it as it is.',
      'Remove the link, then run this again.',
    ].join('\n'),
  );
}

export function listed(paths: readonly string[], most = 5): string {
  const shown = paths.slice(0, most).join(', ');
  return paths.length > most ? `${shown} and ${paths.length - most} more` : shown;
}

export function readStepArgs(
  args: readonly string[],
  strings: readonly string[],
  flags: readonly string[],
): Parsed<{ positionals: string[]; values: Record<string, string | boolean | undefined> }> {
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      options: Object.fromEntries([
        ...strings.map((name) => [name, { type: 'string' as const }]),
        ...flags.map((name) => [name, { type: 'boolean' as const }]),
      ]),
      allowPositionals: true,
      strict: true,
    });
    return { ok: true, params: { positionals, values: values as Record<string, string | boolean | undefined> } };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

export function threadNumber(text: string | undefined): Parsed<number | undefined> {
  if (text === undefined) return { ok: true, params: undefined };
  if (!/^[1-9][0-9]{0,15}$/.test(text)) return { ok: false, problem: `${text} is not a Thread number. Run \`primum thread list\` to see them.` };
  return { ok: true, params: Number(text) };
}

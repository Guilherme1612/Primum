import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { gitIn, type Git } from './git.ts';
import { refuse, type Deps } from './outcome.ts';
import { isFolder } from './project.ts';
import type { Project, Thread } from './store.ts';
import { findThread, isInside, type ThreadRef } from './thread.ts';

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export type ThreadOf = { thread: Thread; project: Project };

export type OnThread = ThreadOf & { git: Git };

export function threadOf(deps: Deps, ref: ThreadRef): ThreadOf {
  const thread = findThread(deps.store, ref);
  const project = deps.store.projectById(thread.projectId);
  if (!project) refuse(`The Project of the Thread ${thread.id} is gone.`);
  return { thread, project };
}

export function onThread(deps: Deps, ref: ThreadRef): OnThread {
  const { thread, project } = threadOf(deps, ref);
  if (!isFolder(thread.worktree)) refuse(`The Thread worktree of the Thread ${thread.id} is gone: ${thread.worktree}`);
  return { thread, project, git: gitIn(deps, thread.worktree) };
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

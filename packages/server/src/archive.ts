import { readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { changesOf, firstErrorLine, gitIn, type Changes, type Git } from './git.ts';
import { listed, outsideLinks, plural, pointsOutside, refuseOutsideLinks } from './git-kit.ts';
import type { Confirm } from './git-rules.ts';
import { commit, discard, discardCommands, messageMost } from './git-steps.ts';
import { refuse, Stop, type Call, type Deps, type Outcome, type Parsed } from './outcome.ts';
import { isFolder } from './project.ts';
import type { Project, Thread } from './store.ts';
import { terminalIdOfThread } from './terminal-protocol.ts';
import { findThread, isInside, parseThreadRef, readArgs, realPath, type ThreadRef } from './thread.ts';
import { undoLine } from './undo.ts';

type ArchiveAnswer = { kind: 'commit'; message: string } | { kind: 'discard' } | { kind: 'keep' };

export type ArchiveParams = ThreadRef & { answer?: ArchiveAnswer };

export function parseThreadArchive(args: readonly string[], call: Call): Parsed<ArchiveParams> {
  const read = readArgs(args, ['commit'], ['discard', 'keep']);
  if (!read.ok) return read;
  const { positionals, values, flags } = read.params;
  const ref = parseThreadRef(positionals, call);
  if (!ref.ok) return ref;
  const message = values['commit'];
  if ((message === undefined ? 0 : 1) + flags.size > 1) {
    return { ok: false, problem: 'Give one answer at most: --commit <message>, --discard or --keep.' };
  }
  if (message?.trim() === '') return { ok: false, problem: 'The --commit message is empty.' };
  if (message !== undefined && message.length > messageMost) return { ok: false, problem: `A commit message is at most ${messageMost} letters.` };
  const answer: ArchiveAnswer | undefined =
    message !== undefined ? { kind: 'commit', message: message.trim() } : flags.has('discard') ? { kind: 'discard' } : flags.has('keep') ? { kind: 'keep' } : undefined;
  return { ok: true, params: { ...ref.params, ...(answer === undefined ? {} : { answer }) } };
}

export async function threadArchive(params: ArchiveParams, deps: Deps): Promise<Outcome> {
  const thread = findThread(deps.store, params);
  const project = deps.store.projectById(thread.projectId);
  if (!project) refuse(`The Project of the Thread ${thread.id} is gone.`);
  refuseFromInside(thread, params.cwd);
  const changes = await checkArchive(deps, project, thread);
  let first: Done | undefined;
  if (changes !== null && changes.files.length > 0) {
    const { answer } = params;
    if (answer === undefined) askArchive(thread, changes);
    if (answer.kind === 'keep') {
      return { result: 'ok', text: `Kept the Thread ${thread.id} live with its uncommitted changes; nothing changed. A later archive asks again.` };
    }
    const call = { cwd: params.cwd, caller: params.caller, thread: thread.id };
    const step = answer.kind === 'commit' ? await commit({ ...call, message: answer.message, push: false, yes: false }, deps) : await discard({ ...call, yes: true }, deps);
    if (step.result !== 'ok') return step;
    first = step;
  }
  let left: string | undefined;
  try {
    left = await archiveOne(deps, project, thread);
  } catch (error) {
    // The commit or discard stays done, so the reply names it. Its Undo still works,
    // because the Thread worktree is still there.
    if (!first || !(error instanceof Stop) || error.outcome.result === 'ok') throw error;
    const undo = first.undo === undefined ? [] : [undoLine(first.undo)];
    return { ...error.outcome, message: [withoutUndoLine(first), error.outcome.message, ...undo].join('\n') };
  }
  // An Undo of the commit needs the Thread worktree, which is gone now.
  if (first?.undo !== undefined) deps.store.dropUndo(project.id);
  const archived = left === undefined
    ? `Archived the Thread ${thread.id}: its Agent is stopped and its Thread worktree is removed. The branch ${thread.branch} stays.`
    : `Archived the Thread ${thread.id}: its Agent is stopped and the branch ${thread.branch} stays. ${left}`;
  return { result: 'ok', text: [...(first ? [withoutUndoLine(first)] : []), archived].join('\n') };
}

type Done = Extract<Outcome, { result: 'ok' }>;

function withoutUndoLine({ text, undo }: Done): string {
  if (undo === undefined) return text;
  const line = undoLine(undo);
  return text.split('\n').filter((one) => one !== line).join('\n');
}

function askArchive(thread: Thread, changes: Changes): never {
  const confirm: Confirm = {
    step: `Archive the Thread ${thread.id} (${thread.branch})`,
    remote: null,
    lost: `${plural(changes.files.length, 'changed file')}: ${listed(changes.files.map((file) => file.path))}. Git cannot bring discarded changes back.`,
    git: [...discardCommands, `git worktree remove ${thread.worktree}`],
    ok: 'Discard and archive',
    yes: ['--discard'],
  };
  const lines = [
    `${confirm.step}: its Thread worktree has uncommitted changes, so this step asks first.`,
    `With --discard it loses: ${confirm.lost}`,
    'Run it again with one answer:',
    `  --commit <message>  commit them on ${thread.branch}, then archive`,
    '  --discard           discard them, then archive',
    '  --keep              keep the Thread live; nothing changes',
  ];
  throw new Stop({ result: 'refused', message: lines.join('\n'), confirm });
}

// A shell whose folder is inside the Thread worktree holds that folder, so the archive
// could not delete it.
export function refuseFromInside(thread: Thread, cwd: string): void {
  if (!isInside(realPath(cwd), realPath(thread.worktree))) return;
  refuse(
    [
      `This runs inside the Thread worktree of the Thread ${thread.id}, which holds that folder, so Primum could not delete it.`,
      `Run it again from a folder outside ${thread.worktree}.`,
    ].join('\n'),
  );
}

// The uncommitted changes of a Thread worktree that git can remove, checked before anything
// changes. Null when git cannot check it: its folder or the Main checkout is gone, or git
// no longer lists it as a worktree. It refuses a locked worktree, a nested worktree or repo,
// and a link that points outside the worktree.
export async function checkArchive(deps: Deps, project: Project, thread: Thread): Promise<Changes | null> {
  if (!isFolder(thread.worktree) || !isFolder(project.path)) return null;
  const listedHere = await registeredWorktrees(gitIn(deps, project.path));
  const own = listedHere.find((worktree) => samePlace(worktree.path, thread.worktree));
  if (!own) return null;
  if (own.locked) {
    refuse(
      [
        `The Thread worktree of the Thread ${thread.id} is locked, so git would not remove it: ${thread.worktree}`,
        `Unlock it with \`git worktree unlock ${thread.worktree}\`, then run this again.`,
      ].join('\n'),
    );
  }
  const root = realPath(thread.worktree);
  const git = gitIn(deps, thread.worktree);
  const changes = await changesOf(git);
  const nested = new Set<string>();
  for (const { path } of listedHere) {
    const rel = relative(root, path);
    if (rel !== '' && isInside(path, root)) nested.add(`${rel.replaceAll('\\', '/')}/`);
  }
  // Untracked and ignored folders, each as one entry; a repo inside one is never staged.
  const status = (await git.run(['status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=normal'])).split('\0');
  const untracked = status.filter((entry) => entry.startsWith('?? ') || entry.startsWith('!! ')).map((entry) => entry.slice(3));
  const links = new Set(outsideLinks(root, [...untracked, ...changes.files.map((file) => file.path)]));
  for (const entry of untracked) {
    if (entry.endsWith('/') && !links.has(entry.slice(0, -1))) findNested(root, entry, nested, links);
  }
  if (nested.size > 0) refuseNested(thread, [...nested].sort());
  refuseOutsideLinks(thread, [...links].sort());
  return changes;
}

function refuseNested(thread: Thread, nested: readonly string[]): never {
  const what = nested.length === 1 ? 'a nested worktree or repo' : 'nested worktrees or repos';
  refuse(
    [
      `The Thread worktree of the Thread ${thread.id} holds ${what}: ${listed(nested)}`,
      `Removing the Thread worktree would delete ${nested.length === 1 ? 'it' : 'them'} with all ${nested.length === 1 ? 'its' : 'their'} work, so Primum leaves it as it is.`,
      'Move or remove them yourself, then run this again.',
    ].join('\n'),
  );
}

// Every nested repo at any depth, inside node_modules too, and every link that points
// outside the worktree. It never follows a link.
function findNested(root: string, rel: string, nested: Set<string>, links: Set<string>): void {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((entry) => entry.name === '.git')) {
    nested.add(rel);
    return;
  }
  for (const entry of entries) {
    const path = `${rel}${entry.name}`;
    if (entry.isSymbolicLink()) {
      if (pointsOutside(root, path)) links.add(path);
    } else if (entry.isDirectory()) {
      findNested(root, `${path}/`, nested, links);
    }
  }
}

// Stops the Agent, removes the Thread worktree with git (never with --force, so git itself
// refuses a worktree with changes), and marks the Thread archived. The branch stays. It
// removes only the Thread's own registration and deletes no file git could not check; what
// it gives back names a folder it left.
export async function archiveOne(deps: Deps, project: Project, thread: Thread): Promise<string | undefined> {
  const { store, host, statuses, shells } = deps;
  const terminal = terminalIdOfThread(thread.id);
  store.setThreadState(thread.id, 'stopped');
  await host.stop(terminal);
  statuses.reset(thread.id);
  await shells.close(thread.id);
  const main = isFolder(project.path) ? gitIn(deps, project.path) : undefined;
  const isOwn = (worktree: Worktree) => samePlace(worktree.path, thread.worktree);
  let left: string | undefined;
  if (main && (await registeredWorktrees(main)).some(isOwn)) {
    const removed = await main.attempt(['worktree', 'remove', thread.worktree]);
    if (removed.kind === 'failed' && isFolder(thread.worktree) && (await registeredWorktrees(main)).some(isOwn)) {
      refuse(
        [
          `git did not remove the Thread worktree of the Thread ${thread.id}: ${firstErrorLine(removed.stderr)}`,
          `The Thread ${thread.id} stays live, with its Agent stopped.`,
        ].join('\n'),
      );
    }
    // git checked the worktree and forgot it, but may not have deleted every file, as when a
    // process still held one. What is left is clean, so the delete finishes here.
    if (isFolder(thread.worktree)) left = deleteLeftover(thread.worktree, null);
  } else if (isFolder(thread.worktree)) {
    left = deleteLeftover(thread.worktree, main ? 'git no longer lists it as a worktree' : `the Main checkout of ${project.name} is gone`);
  }
  store.archiveThread(thread.id);
  await host.forget(terminal);
  return left;
}

// What is left of a Thread worktree. `unchecked` says why git did not check it; then the
// folder goes only when it holds nothing but empty folders.
function deleteLeftover(folder: string, unchecked: string | null): string | undefined {
  if (unchecked !== null && holdsAnything(folder)) return `Primum left its Thread worktree folder, because ${unchecked}, so git cannot check it: ${folder}`;
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    return undefined;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : String(error);
    return `Primum could not delete what is left of its Thread worktree folder (${code}); delete it once no program uses it: ${folder}`;
  }
}

function holdsAnything(folder: string): boolean {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => !entry.isDirectory() || holdsAnything(join(folder, entry.name)));
}

type Worktree = { path: string; locked: boolean };

async function registeredWorktrees(git: Git): Promise<Worktree[]> {
  const records = (await git.run(['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  return records
    .map((record) => record.split('\0'))
    .filter(([first]) => first?.startsWith('worktree '))
    .map(([first = '', ...fields]) => ({
      path: realPath(first.slice('worktree '.length)),
      locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
    }));
}

function samePlace(a: string, b: string): boolean {
  return relative(realPath(a), realPath(b)) === '';
}

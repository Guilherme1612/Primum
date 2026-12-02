import { rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { archiveOne, checkArchive, refuseFromInside } from './archive.ts';
import { listed, plural, readStepArgs, stepped, Stop } from './git-kit.ts';
import { asks, discard, discardCommands } from './git-steps.ts';
import type { Call, Deps, Parsed } from './outcome.ts';
import { findProject, isFolder } from './project.ts';
import { savedOutputPath } from './saved-output.ts';
import type { Project, Thread } from './store.ts';
import { terminalIdOfThread } from './terminal-protocol.ts';
import { isInside, pathPart, realPath } from './thread.ts';

export type ProjectRemoveParams = { project: string; yes: boolean; discard: boolean } & Call;

export function parseProjectRemove(args: readonly string[], call: Call): Parsed<ProjectRemoveParams> {
  const read = readStepArgs(args, [], ['yes', 'discard']);
  if (!read.ok) return read;
  const [project, ...extra] = read.params.positionals;
  if (project === undefined || extra.length > 0) return { ok: false, problem: 'Give one <project>.' };
  return { ok: true, params: { ...call, project, yes: read.params.values['yes'] === true, discard: read.params.values['discard'] === true } };
}

type LiveThread = { thread: Thread; changed: string[] };

export const projectRemove = stepped(async (params: ProjectRemoveParams, deps: Deps) => {
  const { store, home, host } = deps;
  const project = findProject(store, params.project);
  if ('result' in project) throw new Stop(project);
  const threads = store.listThreads().filter((thread) => thread.projectId === project.id);

  // Every Live thread is checked before anything changes.
  const live: LiveThread[] = [];
  for (const thread of threads.filter((one) => one.state !== 'archived')) {
    refuseFromInside(thread, params.cwd);
    const changes = await checkArchive(deps, project, thread);
    live.push({ thread, changed: changes?.files.map((file) => file.path) ?? [] });
  }
  const changed = live.filter((one) => one.changed.length > 0);
  if (live.length > 0 && (!params.yes || (changed.length > 0 && !params.discard))) askRemove(project, live, changed, params.yes);

  const left: string[] = [];
  for (const { thread, changed: files } of live) {
    if (files.length > 0) {
      const discarded = await discard({ cwd: home, caller: { kind: 'user' }, thread: thread.id, yes: true }, deps);
      if (discarded.result !== 'ok') return discarded;
    }
    const note = await archiveOne(deps, project, thread);
    if (note !== undefined) left.push(`The Thread ${thread.id}: ${note}`);
  }
  for (const thread of threads) {
    const saved = savedOutputPath(home, terminalIdOfThread(thread.id));
    await host.forget(terminalIdOfThread(thread.id));
    rmSync(saved, { force: true });
    rmSync(`${saved}.tmp`, { force: true });
  }
  store.removeProject(project.id);
  const kept = removeEmptyFolders(home, project, threads);

  const lines = [
    `Removed the Project ${project.name}: ${plural(threads.length, 'Thread')} with their history and saved output.`,
    ...(live.length === 0 ? [] : [`Archived first: ${live.map(({ thread }) => `the Thread ${thread.id}`).join(', ')}.`]),
    `The Main checkout (${project.path}) and its branches stay.`,
    ...left,
    ...kept.map((folder) => `Left the folder ${folder}: it is not empty.`),
  ];
  return { result: 'ok', text: lines.join('\n') };
});

function askRemove(project: Project, live: readonly LiveThread[], changed: readonly LiveThread[], yes: boolean): never {
  const lost = [
    `${plural(live.length, 'Live thread')}: ${live.map(({ thread }) => `${thread.id} (${thread.title})`).join(', ')}. Their Agents stop and their Thread worktrees go; the branches stay.`,
    ...changed.map(({ thread, changed: files }) => `The Thread ${thread.id} has ${plural(files.length, 'uncommitted change')}: ${listed(files)}; git cannot bring them back.`),
    `The history of every Thread of ${project.name} goes too.`,
  ].join(' ');
  const git = live.flatMap(({ thread, changed: files }) => [
    ...(files.length > 0 ? discardCommands.map((command) => command.replace(/^git /, `git -C ${thread.worktree} `)) : []),
    `git worktree remove ${thread.worktree}`,
  ]);
  const why = yes
    ? `${changed.length === 1 ? 'a Thread worktree has' : 'Thread worktrees have'} uncommitted changes, so this asks first.`
    : `it has ${plural(live.length, 'Live thread')}, so this asks first.`;
  asks(
    {
      step: `Remove the Project ${project.name}`,
      remote: null,
      lost,
      git,
      ok: changed.length > 0 ? 'Discard and remove' : 'Remove project',
      yes: changed.length > 0 ? ['--yes', '--discard'] : ['--yes'],
    },
    why,
  );
}

function removeEmptyFolders(home: string, project: Project, threads: readonly Thread[]): string[] {
  const root = realPath(join(home, 'worktrees'));
  const folders = new Set<string>();
  for (const folder of [join(root, pathPart(project.name)), ...threads.map((thread) => dirname(thread.worktree))]) {
    const real = realPath(folder);
    if (real !== root && isInside(real, root)) folders.add(real);
  }
  const kept: string[] = [];
  for (const folder of folders) {
    if (!isFolder(folder)) continue;
    try {
      rmdirSync(folder);
    } catch {
      kept.push(folder);
    }
  }
  return kept;
}

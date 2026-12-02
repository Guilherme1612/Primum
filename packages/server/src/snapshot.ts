import type { AgentModule } from './agent-module.ts';
import type { Deps } from './outcome.ts';
import type { Settings } from './settings.ts';
import type { Project, Thread } from './store.ts';
import type { Wait } from './thread-status.ts';
import type { UpdateOffer } from './update-view.ts';

export type Snapshot = {
  projects: SnapshotProject[];
  threads: SnapshotThread[];
  agents: SnapshotAgent[];
  promptBox: Settings['promptBox'];
  // Every Needs me card, oldest first.
  waits: Wait[];
  // A newer Primum release; null when there is none.
  update: UpdateOffer | null;
};

// In project bar order: the pinned Projects first.
export type SnapshotProject = Pick<
  Project,
  'id' | 'name' | 'path' | 'remote' | 'pinned' | 'icon' | 'defaultBranch' | 'setupCommand' | 'setupConfirmed' | 'askOutward'
>;

// Oldest first. `chatVersion` grows with each change to the Thread's Chat view, which the
// window then reads with `GET /threads/<id>/chat?since=<version>`. `readerDrift` names the
// format the reader did not know; the Thread then shows the Terminal view only. `shell`:
// its Thread shell runs. `hooks`: a hook call of its Agent arrived since the server started.
export type SnapshotThread = Pick<
  Thread,
  'id' | 'projectId' | 'agent' | 'title' | 'branch' | 'baseBranch' | 'state' | 'status' | 'pinned' | 'readerDrift' | 'createdAt' | 'archivedAt'
> & { chatVersion: number; shell: boolean; hooks: boolean };

// The Agents a New thread dialog offers. `chat`: its Threads open in the Chat view.
export type SnapshotAgent = Pick<AgentModule, 'id' | 'displayName'> & { chat: boolean; hookHint: string | null };

export function snapshot(
  { store, modules, settings, statuses, shells, updates }: Pick<Deps, 'store' | 'modules' | 'settings' | 'statuses' | 'shells' | 'updates'>,
): Snapshot {
  const versions = store.chatVersions();
  return {
    projects: store.listProjects().map(({ id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward }) => ({
      id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward,
    })),
    threads: store.listThreads().map(({ id, projectId, agent, title, branch, baseBranch, state, status, pinned, readerDrift, createdAt, archivedAt }) => ({
      id, projectId, agent, title, branch, baseBranch, state, status, pinned, readerDrift, createdAt, archivedAt,
      chatVersion: versions.get(id) ?? 0, shell: shells.has(id), hooks: statuses.heardHooks(id),
    })),
    agents: modules.map(({ id, displayName, reader, hookHint }) => ({ id, displayName, chat: reader !== undefined, hookHint: hookHint ?? null })),
    promptBox: settings.current().promptBox,
    waits: statuses.waits(),
    update: updates.offer(),
  };
}

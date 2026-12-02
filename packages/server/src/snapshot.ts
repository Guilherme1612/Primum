import type { AgentModule } from './agent-module.ts';
import type { Settings } from './settings.ts';
import type { Project, Store, Thread } from './store.ts';
import type { StatusBoard, Wait } from './thread-status.ts';

export type Snapshot = {
  projects: SnapshotProject[];
  threads: SnapshotThread[];
  agents: SnapshotAgent[];
  promptBox: Settings['promptBox'];
  // Every Needs me card, oldest first.
  waits: Wait[];
};

// In project bar order: the pinned Projects first.
export type SnapshotProject = Pick<
  Project,
  'id' | 'name' | 'path' | 'remote' | 'pinned' | 'icon' | 'defaultBranch' | 'setupCommand' | 'setupConfirmed' | 'askOutward'
>;

// Oldest first. `chatVersion` grows with each change to the Thread's Chat view, which the
// window then reads with `GET /threads/<id>/chat?since=<version>`. `readerDrift` names the
// format the reader did not know; the Thread then shows the Terminal view only.
export type SnapshotThread = Pick<
  Thread,
  'id' | 'projectId' | 'agent' | 'title' | 'branch' | 'baseBranch' | 'state' | 'status' | 'readerDrift' | 'createdAt' | 'archivedAt'
> & { chatVersion: number };

// The Agents a New thread dialog offers. `chat`: its Threads open in the Chat view.
export type SnapshotAgent = Pick<AgentModule, 'id' | 'displayName'> & { chat: boolean };

export function snapshot(store: Store, modules: readonly AgentModule[], settings: Settings, statuses: StatusBoard): Snapshot {
  const versions = store.chatVersions();
  return {
    projects: store.listProjects().map(({ id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward }) => ({
      id, name, path, remote, pinned, icon, defaultBranch, setupCommand, setupConfirmed, askOutward,
    })),
    threads: store.listThreads().map(({ id, projectId, agent, title, branch, baseBranch, state, status, readerDrift, createdAt, archivedAt }) => ({
      id, projectId, agent, title, branch, baseBranch, state, status, readerDrift, createdAt, archivedAt, chatVersion: versions.get(id) ?? 0,
    })),
    agents: modules.map(({ id, displayName, reader }) => ({ id, displayName, chat: reader !== undefined })),
    promptBox: settings.promptBox,
    waits: statuses.waits(),
  };
}

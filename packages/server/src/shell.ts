import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { shellSpec } from './launch.ts';
import type { Deps, Outcome } from './outcome.ts';
import { isFolder } from './project.ts';
import { savedOutputPath } from './saved-output.ts';
import type { Store, Thread } from './store.ts';
import type { TerminalHost } from './terminal-host.ts';
import { shellIdOfThread, threadIdOfShell } from './terminal-protocol.ts';
import { findThread, type ThreadRef } from './thread.ts';

const startSize = { cols: 120, rows: 12 };

// The Thread shells that run. The terminal host owns them; this is what the server knows of
// them, for the snapshot.
export type Shells = {
  has(threadId: number): boolean;
  // 'running': the Thread has its Thread shell open already.
  open(thread: Thread, bin: string): Promise<'opened' | 'running'>;
  // The terminal host says the Thread shell ended. True when the server knew it ran.
  exited(threadId: number): boolean;
  // Archive: ends the Thread shell and deletes its output, before the worktree goes.
  close(threadId: number): Promise<void>;
  // The terminal ids that run in the terminal host, at start and when the link to it is lost.
  recover(running: readonly string[]): void;
};

export function openShells({ host, store, home }: { host: TerminalHost; store: Store; home: string }): Shells {
  const open = new Set<number>();
  return {
    has: (threadId) => open.has(threadId),
    async open(thread, bin) {
      const started = await host.start(shellIdOfThread(thread.id), shellSpec(thread.worktree, startSize, bin));
      if (started === 'running') return 'running';
      if (started.running) open.add(thread.id);
      return 'opened';
    },
    exited: (threadId) => open.delete(threadId),
    async close(threadId) {
      const id = shellIdOfThread(threadId);
      await host.forget(id);
      open.delete(threadId);
      // A shell that stands in the folder would hold it. Its output is not kept.
      const saved = savedOutputPath(home, id);
      rmSync(saved, { force: true });
      rmSync(`${saved}.tmp`, { force: true });
    },
    recover(running) {
      open.clear();
      for (const id of running) {
        const threadId = threadIdOfShell(id);
        const thread = threadId === undefined ? undefined : store.threadById(threadId);
        if (thread && thread.state !== 'archived') open.add(thread.id);
      }
    },
  };
}

// `primum shell open`: the Thread shell runs the user's own shell in the Thread worktree,
// as a second terminal of the Thread in the terminal host. It holds no Agent, takes no
// hooks and raises no status. It closes when the user types `exit` in it, or when the
// Thread is archived; then `primum shell open` opens it again.
export async function shellOpen(ref: ThreadRef, { store, shells, primum }: Deps): Promise<Outcome> {
  const thread = findThread(store, ref);
  if (!isFolder(thread.worktree)) return { result: 'refused', message: `The Thread worktree of the Thread ${thread.id} is gone: ${thread.worktree}` };
  const opened = await shells.open(thread, dirname(primum));
  if (opened === 'running') {
    return { result: 'refused', message: `The Thread ${thread.id} has its Thread shell open already; a Thread has one at most. Type exit in it to close it.` };
  }
  return { result: 'ok', text: `Opened the Thread shell of the Thread ${thread.id} in ${thread.worktree}.` };
}

import { commitOf, gitIn, refuse, shortSha, stepped, Stop } from './git-kit.ts';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import { isFolder } from './project.ts';
import type { Project } from './store.ts';

// What Undo needs to take a local step back. Primum keeps one per Project: the last
// local step. A new step, a push, or the Undo itself drops it, so an old Undo button
// cannot take back a newer step.
export type UndoStep =
  | { kind: 'branch-created'; branch: string; sha: string }
  | { kind: 'branch-renamed'; from: string; to: string; threadId: number | null }
  | { kind: 'branch-deleted'; branch: string; sha: string }
  | { kind: 'head-moved'; branch: string; before: string; after: string; mode: 'mixed' | 'keep' };

export function saveUndo({ store }: Deps, projectId: number, threadId: number | null, step: UndoStep): number {
  return store.saveUndo(projectId, threadId, JSON.stringify(step));
}

export function undoLine(id: number): string {
  return `Undo: primum undo ${id}`;
}

function parseUndoStep(json: string): UndoStep | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || !('kind' in value)) return undefined;
  const text = (key: string) => (key in value && typeof (value as Record<string, unknown>)[key] === 'string' ? (value as Record<string, string>)[key] : undefined);
  const branch = text('branch');
  const sha = text('sha');
  switch (value.kind) {
    case 'branch-created':
    case 'branch-deleted':
      return branch !== undefined && sha !== undefined ? { kind: value.kind, branch, sha } : undefined;
    case 'branch-renamed': {
      const from = text('from');
      const to = text('to');
      const threadId = 'threadId' in value ? value.threadId : undefined;
      if (from === undefined || to === undefined || !(threadId === null || typeof threadId === 'number')) return undefined;
      return { kind: 'branch-renamed', from, to, threadId };
    }
    case 'head-moved': {
      const before = text('before');
      const after = text('after');
      const mode = text('mode');
      if (branch === undefined || before === undefined || after === undefined || (mode !== 'mixed' && mode !== 'keep')) return undefined;
      return { kind: 'head-moved', branch, before, after, mode };
    }
    default:
      return undefined;
  }
}

export type UndoParams = { id: number } & Call;

export function parseUndo(args: readonly string[], call: Call): Parsed<UndoParams> {
  const [id, ...extra] = args;
  if (id === undefined || extra.length > 0 || !/^[1-9][0-9]{0,15}$/.test(id)) return { ok: false, problem: 'Give the number of the step to undo.' };
  return { ok: true, params: { id: Number(id), ...call } };
}

export const undo = stepped(async ({ id, caller }: UndoParams, deps: Deps): Promise<Outcome> => {
  const { store } = deps;
  const record = store.undoById(id);
  if (!record) {
    refuse(`There is no step ${id} to undo. Undo takes back only the last local step of a Project, once.`);
  }
  if (caller.kind === 'thread' && record.threadId !== caller.threadId) {
    refuse(`An Agent's reach is its own Thread: the Agent of the Thread ${caller.threadId} cannot undo a step of another.`);
  }
  const project = store.projectById(record.projectId);
  const step = parseUndoStep(record.step);
  if (!project || !step) refuse(`Primum cannot read the step ${id}, so it cannot undo it.`);
  const text = await undoStep(deps, project, record.threadId, step);
  store.dropUndo(project.id);
  return { result: 'ok', text };
});

async function undoStep(deps: Deps, project: Project, threadId: number | null, step: UndoStep): Promise<string> {
  const { store } = deps;
  switch (step.kind) {
    case 'branch-created': {
      const git = gitIn(deps, project.path);
      if ((await commitOf(git, `refs/heads/${step.branch}`)) !== step.sha) {
        refuse(`The branch ${step.branch} moved since Primum created it, so Undo leaves it.`);
      }
      await git.run(['branch', '-D', '--', step.branch]);
      return `Undo: deleted the new branch ${step.branch}.`;
    }
    case 'branch-deleted': {
      const git = gitIn(deps, project.path);
      if (await commitOf(git, `refs/heads/${step.branch}`)) refuse(`There is a branch ${step.branch} again, so Undo leaves it.`);
      await git.run(['branch', '--no-track', step.branch, step.sha]);
      return `Undo: the branch ${step.branch} is back at ${shortSha(step.sha)}.`;
    }
    case 'branch-renamed': {
      const git = gitIn(deps, project.path);
      if (await commitOf(git, `refs/heads/${step.from}`)) refuse(`There is a branch ${step.from} again, so Undo cannot give the old name back.`);
      await git.run(['branch', '-m', step.to, step.from]);
      if (step.threadId !== null && store.threadById(step.threadId)) store.setThreadBranch(step.threadId, step.from);
      return `Undo: the branch ${step.to} is ${step.from} again.`;
    }
    case 'head-moved': {
      const thread = threadId === null ? undefined : store.threadById(threadId);
      if (!thread || !isFolder(thread.worktree)) refuse('The Thread worktree of that step is gone, so Undo cannot run.');
      const git = gitIn(deps, thread.worktree);
      const head = await git.attempt(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (head.kind !== 'ok' || head.stdout.trim() !== step.branch || (await commitOf(git, 'HEAD')) !== step.after) {
        refuse(`The branch ${step.branch} moved since that step, so Undo leaves it.`);
      }
      const pushed = await commitOf(git, `refs/remotes/${project.remote}/${step.branch}`);
      if (pushed && (await git.attempt(['merge-base', '--is-ancestor', step.after, pushed])).kind === 'ok') {
        refuse(`The step is already on ${project.remote}, so Undo leaves it. Revert the commit instead.`);
      }
      const reset = await git.attempt(['reset', step.mode === 'mixed' ? '--mixed' : '--keep', '-q', step.before]);
      if (reset.kind === 'failed') {
        throw new Stop({ result: 'refused', message: `Undo would overwrite uncommitted changes of ${step.branch}. Commit or discard them first.` });
      }
      return step.mode === 'mixed'
        ? `Undo: the commit is gone from ${step.branch}, and its changes are back in the worktree.`
        : `Undo: ${step.branch} is back at ${shortSha(step.before)}.`;
    }
    default: {
      const _exhaustive: never = step;
      return _exhaustive;
    }
  }
}

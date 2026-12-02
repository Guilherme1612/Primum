// The rules table: how each git step of a Project's buttons and Commands guards itself.
// An Agent's own `git` calls go through the Agent's own permission prompts instead.
//
// - `local`: runs at once, and Undo can take it back.
// - `outward`: other people see it; it asks first only when the Project asks before outward steps.
// - `always-ask`: it loses work or rewrites a pushed branch, so it always asks.
// - `not-offered`: Primum has no Command and no button for it.
export type StepKind = 'local' | 'outward' | 'always-ask' | 'not-offered';

export const gitRules = {
  'branch-create': { name: 'Create a branch', kind: 'local' },
  'branch-rename': { name: 'Rename a branch (the local name)', kind: 'local' },
  commit: { name: 'Commit', kind: 'local' },
  rebase: { name: 'Rebase onto the Base branch, with nothing pushed', kind: 'local' },
  'merge-base': { name: 'Merge the Base branch in', kind: 'local' },
  revert: { name: 'Revert a commit on a Thread branch', kind: 'local' },
  'branch-delete-merged': { name: 'Delete a branch whose commits are on another branch', kind: 'local' },
  push: { name: 'Push', kind: 'outward' },
  'pr-create': { name: 'Open a pull request', kind: 'outward' },
  'pr-merge': { name: 'Merge a pull request', kind: 'outward' },
  'rebase-pushed': { name: 'Rebase a pushed branch, then push with --force-with-lease', kind: 'always-ask' },
  'branch-delete-unmerged': { name: 'Delete a branch with commits on no other branch', kind: 'always-ask' },
  discard: { name: 'Discard uncommitted changes', kind: 'always-ask' },
  'archive-dirty': { name: 'Archive a Thread with uncommitted changes', kind: 'always-ask' },
  'merge-default-local': { name: 'Merge locally into the default branch', kind: 'not-offered' },
  'force-push': { name: 'Force push without a lease', kind: 'not-offered' },
  'policy-bypass': { name: 'Bypass a branch policy', kind: 'not-offered' },
} as const satisfies Record<string, { name: string; kind: StepKind }>;

export type GitStep = keyof typeof gitRules;

export function asksFirst(step: GitStep, askOutward: boolean): boolean {
  const { kind } = gitRules[step];
  return kind === 'always-ask' || (kind === 'outward' && askOutward);
}

// What a step that asks first shows in its Dialog, and what `primum` prints when it refuses
// without `--yes`: the step, the remote it reaches, what is lost, and the git commands it runs.
// `yes`: the options that say yes, which the same call gets again once the user confirms.
export type Confirm = { step: string; remote: string | null; lost: string | null; git: string[]; ok: string; yes: string[] };

export function parseConfirm(value: unknown): Confirm | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { step, remote, lost, git, ok, yes } = value as Record<string, unknown>;
  const textOrNull = (item: unknown): item is string | null => item === null || typeof item === 'string';
  const texts = (items: unknown): items is string[] => Array.isArray(items) && items.every((line) => typeof line === 'string');
  if (typeof step !== 'string' || typeof ok !== 'string' || !textOrNull(remote) || !textOrNull(lost)) return undefined;
  if (!texts(git) || !texts(yes) || !yes.every((option) => option.startsWith('--'))) return undefined;
  return { step, remote, lost, git, ok, yes };
}

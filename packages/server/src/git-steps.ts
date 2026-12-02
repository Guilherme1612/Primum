import { firstErrorLine } from './git.ts';
import {
  branchRef, changesOf, checkBranchName, commitOf, count, gitIn, listed, onThread, outsideLinks, plural, readStepArgs, refuse,
  refuseOutsideLinks, shortRef, shortSha, stepped, Stop, threadNumber, type Changes, type Git, type OnThread,
} from './git-kit.ts';
import { asksFirst, type Confirm, type GitStep } from './git-rules.ts';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import { findProject } from './project.ts';
import type { Project, Thread } from './store.ts';
import { realPath } from './thread.ts';
import { saveUndo, undoLine, type UndoStep } from './undo.ts';

const remoteTimeoutMs = 120_000;
export const messageMost = 5000;

function guard(step: GitStep, project: Project, yes: boolean, confirm: Omit<Confirm, 'yes'>): void {
  if (asksFirst(step, project.askOutward) && !yes) asks({ ...confirm, yes: ['--yes'] });
}

export function asks(confirm: Confirm, why = 'this step asks first.'): never {
  const lines = [
    `${confirm.step}: ${why}`,
    ...(confirm.lost === null ? [] : [`It loses: ${confirm.lost}`]),
    `It runs: ${confirm.git.join('; ')}`,
    `Run it again with ${confirm.yes.join(' ')} to go on.`,
  ];
  throw new Stop({ result: 'refused', message: lines.join('\n'), confirm });
}

function stepDone(text: string, undo?: number): Outcome {
  return undo === undefined ? { result: 'ok', text } : { result: 'ok', text: `${text}\n${undoLine(undo)}`, undo };
}

function projectNamed(store: Deps['store'], name: string): Project {
  const project = findProject(store, name);
  if ('result' in project) throw new Stop(project);
  return project;
}

function mainGit(deps: Deps, project: Project): Git {
  return gitIn(deps, project.path);
}

function notDefault(project: Project, branch: string): void {
  if (branch === project.defaultBranch) refuse(`${branch} is the default branch of ${project.name}; Primum leaves it as it is.`);
}

export type BranchCreateParams = { project: string; name: string; from?: string };

export function parseBranchCreate(args: readonly string[]): Parsed<BranchCreateParams> {
  const read = readStepArgs(args, ['from'], []);
  if (!read.ok) return read;
  const [project, name, ...extra] = read.params.positionals;
  if (project === undefined || name === undefined || extra.length > 0) return { ok: false, problem: 'Give the <project> and the <name> of the new branch.' };
  const from = read.params.values['from'];
  return { ok: true, params: { project, name, ...(typeof from === 'string' ? { from } : {}) } };
}

export const branchCreate = stepped(async (params: BranchCreateParams, deps: Deps) => {
  const project = projectNamed(deps.store, params.project);
  const git = mainGit(deps, project);
  await checkBranchName(git, params.name);
  if (await commitOf(git, `refs/heads/${params.name}`)) refuse(`There is already a branch ${params.name}.`);
  const from = params.from ?? project.defaultBranch;
  if (from === null) refuse(`Primum does not know the default branch of ${project.name}. Give --from <branch>.`);
  await checkBranchName(git, from);
  const start = await branchRef(git, project, from);
  if (start === null) refuse(`There is no branch ${from} in ${project.name}.`);
  await git.run(['branch', '--no-track', params.name, start]);
  const sha = await commitOf(git, `refs/heads/${params.name}`);
  if (sha === null) refuse(`git did not create the branch ${params.name}.`);
  const undo = saveUndo(deps, project.id, null, { kind: 'branch-created', branch: params.name, sha });
  return stepDone(`Created the branch ${params.name} from ${shortRef(start)} (${shortSha(sha)}).`, undo);
});

export type BranchRenameParams = { project: string; branch: string; name: string };

export function parseBranchRename(args: readonly string[]): Parsed<BranchRenameParams> {
  const [project, branch, name, ...extra] = args;
  if (project === undefined || branch === undefined || name === undefined || extra.length > 0 || [project, branch, name].some((arg) => arg.startsWith('-'))) {
    return { ok: false, problem: 'Give the <project>, the <branch>, and its new <name>.' };
  }
  return { ok: true, params: { project, branch, name } };
}

export const branchRename = stepped(async ({ project: projectName, branch, name }: BranchRenameParams, deps: Deps) => {
  const { store } = deps;
  const project = projectNamed(store, projectName);
  const git = mainGit(deps, project);
  notDefault(project, branch);
  await checkBranchName(git, branch);
  await checkBranchName(git, name);
  if (!(await commitOf(git, `refs/heads/${branch}`))) refuse(`There is no local branch ${branch}.`);
  if (await commitOf(git, `refs/heads/${name}`)) refuse(`There is already a branch ${name}.`);
  await git.run(['branch', '-m', branch, name]);
  const thread = store.liveThreadOnBranch(project.id, branch);
  if (thread) store.setThreadBranch(thread.id, name);
  const undo = saveUndo(deps, project.id, null, { kind: 'branch-renamed', from: branch, to: name, threadId: thread?.id ?? null });
  const remote = await commitOf(git, `refs/remotes/${project.remote}/${branch}`);
  const lines = [
    `Renamed the branch ${branch} to ${name}${thread ? ` (the branch of the Thread ${thread.id})` : ''}.`,
    ...(remote ? [`The branch on ${project.remote} keeps the name ${branch}.`] : []),
  ];
  return stepDone(lines.join('\n'), undo);
});

export type BranchDeleteParams = { project: string; branch: string; yes: boolean };

export function parseBranchDelete(args: readonly string[]): Parsed<BranchDeleteParams> {
  const read = readStepArgs(args, [], ['yes']);
  if (!read.ok) return read;
  const [project, branch, ...extra] = read.params.positionals;
  if (project === undefined || branch === undefined || extra.length > 0) return { ok: false, problem: 'Give the <project> and the <branch>.' };
  return { ok: true, params: { project, branch, yes: read.params.values['yes'] === true } };
}

export const branchDelete = stepped(async ({ project: projectName, branch, yes }: BranchDeleteParams, deps: Deps) => {
  const { store } = deps;
  const project = projectNamed(store, projectName);
  const git = mainGit(deps, project);
  notDefault(project, branch);
  await checkBranchName(git, branch);
  const sha = await commitOf(git, `refs/heads/${branch}`);
  if (sha === null) refuse(`There is no local branch ${branch}.`);
  const thread = store.liveThreadOnBranch(project.id, branch);
  if (thread) refuse(`The branch ${branch} has the Live thread ${thread.id}. Archive its Thread first.`);
  const only = await count(git, [`refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes']);
  if (only > 0) {
    guard('branch-delete-unmerged', project, yes, {
      step: `Delete the branch ${branch}`,
      remote: null,
      lost: `${plural(only, 'commit')} on no other branch. Undo can bring the branch back until the next step.`,
      git: [`git branch -D ${branch}`],
      ok: 'Delete',
    });
  }
  await git.run(['branch', '-D', branch]);
  const undo = saveUndo(deps, project.id, null, { kind: 'branch-deleted', branch, sha });
  return stepDone(`Deleted the branch ${branch} (it was at ${shortSha(sha)}).`, undo);
});

export type CommitParams = { thread?: number; message: string; push: boolean; yes: boolean } & Call;

export function parseCommit(args: readonly string[], call: Call): Parsed<CommitParams> {
  const read = readStepArgs(args, ['message'], ['push', 'yes']);
  if (!read.ok) return read;
  const [thread, ...extra] = read.params.positionals;
  if (extra.length > 0) return { ok: false, problem: 'Give one <thread> at most.' };
  const number = threadNumber(thread);
  if (!number.ok) return number;
  const message = read.params.values['message'];
  if (typeof message !== 'string' || message.trim() === '') return { ok: false, problem: 'Give the commit message with --message <text>.' };
  if (message.length > messageMost) return { ok: false, problem: `A commit message is at most ${messageMost} letters.` };
  return {
    ok: true,
    params: {
      ...call,
      message: message.trim(),
      push: read.params.values['push'] === true,
      yes: read.params.values['yes'] === true,
      ...(number.params === undefined ? {} : { thread: number.params }),
    },
  };
}

export const commit = stepped(async (params: CommitParams, deps: Deps) => {
  const on = onThread(deps.store, deps, params, params.thread);
  const { thread, project, git } = on;
  if (params.push) guardPush(on, params.yes);
  await needBranch(on);
  const changes = await changesOf(git);
  refuseLinksIn(thread, changes);
  const skippedLine = changes.skipped.length === 0 ? [] : [`Skipped (a nested worktree or repo is never staged): ${listed(changes.skipped)}`];
  if (changes.files.length === 0) refuse([`The Thread ${thread.id} has no changes to commit.`, ...skippedLine].join('\n'));
  const before = await headOf(git);
  // Every change, but never a nested worktree or repo: `git add -A` would add it as an
  // embedded repo.
  await git.run(['add', '-A', '--', '.', ...changes.skipped.map((path) => `:(exclude,literal)${path}`)]);
  if ((await git.attempt(['diff', '--cached', '--quiet'])).kind === 'ok') refuse(`The Thread ${thread.id} has no changes to commit.`);
  await git.run(['commit', '-q', '-m', params.message]);
  const after = await headOf(git);
  const done = [`Committed ${plural(changes.files.length, 'file')} on ${thread.branch} (${shortSha(after)}).`, ...skippedLine];
  const undoStep: UndoStep = { kind: 'head-moved', branch: thread.branch, before, after, mode: 'mixed' };
  if (!params.push) return stepDone(done.join('\n'), saveUndo(deps, project.id, thread.id, undoStep));
  const pushed = await pushBranch(deps, on);
  if (pushed !== 'ok') {
    const undo = saveUndo(deps, project.id, thread.id, undoStep);
    return { result: 'failed', message: [...done, `The push failed: ${pushed}`, undoLine(undo)].join('\n') };
  }
  return stepDone([...done, `Pushed ${thread.branch} to ${project.remote}.`].join('\n'));
});

export type PushParams = { thread?: number; yes: boolean } & Call;

export function parseYesThread(args: readonly string[], call: Call): Parsed<PushParams> {
  const read = readStepArgs(args, [], ['yes']);
  if (!read.ok) return read;
  const [thread, ...extra] = read.params.positionals;
  if (extra.length > 0) return { ok: false, problem: 'Give one <thread> at most.' };
  const number = threadNumber(thread);
  if (!number.ok) return number;
  return { ok: true, params: { ...call, yes: read.params.values['yes'] === true, ...(number.params === undefined ? {} : { thread: number.params }) } };
}

export const push = stepped(async (params: PushParams, deps: Deps) => {
  const on = onThread(deps.store, deps, params, params.thread);
  const { thread, project } = on;
  guardPush(on, params.yes);
  const pushed = await pushBranch(deps, on);
  if (pushed !== 'ok') return { result: 'failed', message: `The push failed: ${pushed}` };
  return stepDone(`Pushed ${thread.branch} to ${project.remote}.`);
});

function guardPush({ thread, project }: OnThread, yes: boolean): void {
  guard('push', project, yes, {
    step: `Push ${thread.branch} to ${project.remote}`,
    remote: project.remote,
    lost: null,
    git: [`git push -u ${project.remote} ${thread.branch}`],
    ok: 'Push',
  });
}

async function pushBranch(deps: Deps, { thread, project, git }: OnThread): Promise<'ok' | string> {
  const ref = `refs/heads/${thread.branch}`;
  const pushed = await git.attempt(['push', '-u', project.remote, `${ref}:${ref}`], remoteTimeoutMs);
  if (pushed.kind === 'failed') return firstErrorLine(pushed.stderr);
  deps.store.dropUndo(project.id);
  return 'ok';
}

export type ThreadParams = { thread?: number } & Call;

export function parseThreadOnly(args: readonly string[], call: Call): Parsed<ThreadParams> {
  const [thread, ...extra] = args;
  if (extra.length > 0) return { ok: false, problem: 'Give one <thread> at most.' };
  const number = threadNumber(thread);
  if (!number.ok) return number;
  return { ok: true, params: { ...call, ...(number.params === undefined ? {} : { thread: number.params }) } };
}

export const mergeBase = stepped(async (params: ThreadParams, deps: Deps) => {
  const on = onThread(deps.store, deps, params, params.thread);
  const { thread, project, git } = on;
  await needBranch(on);
  await needClean(git, thread.branch);
  const base = await freshBase(on);
  const behind = await count(git, [`HEAD..${base}`]);
  if (behind === 0) return stepDone(`${thread.branch} already has every commit of ${shortRef(base)}.`);
  const before = await headOf(git);
  const merged = await git.attempt(['merge', '--no-edit', '-q', base]);
  if (merged.kind === 'failed') await stopOnConflict(git, ['merge', '--abort'], `Merging ${shortRef(base)} into ${thread.branch}`, merged.stderr);
  const after = await headOf(git);
  const undo = saveUndo(deps, project.id, thread.id, { kind: 'head-moved', branch: thread.branch, before, after, mode: 'keep' });
  return stepDone(`Merged ${shortRef(base)} into ${thread.branch}: ${plural(behind, 'new commit')}.`, undo);
});

export const rebase = stepped(async (params: PushParams, deps: Deps) => {
  const on = onThread(deps.store, deps, params, params.thread);
  const { thread, project, git } = on;
  await needBranch(on);
  await needClean(git, thread.branch);
  const base = await freshBase(on);
  const behind = await count(git, [`HEAD..${base}`]);
  if (behind === 0) return stepDone(`${thread.branch} is already on top of ${shortRef(base)}.`);
  const branchRefName = `refs/heads/${thread.branch}`;
  // The commit the remote had when Primum last fetched: the push goes only if it still has it.
  const lease = await commitOf(git, `refs/remotes/${project.remote}/${thread.branch}`);
  if (lease !== null) {
    if ((await git.attempt(['merge-base', '--is-ancestor', lease, 'HEAD'])).kind !== 'ok') {
      refuse(`${project.remote} has commits on ${thread.branch} that the Thread does not have. Merge ${shortRef(base)} in instead.`);
    }
    guard('rebase-pushed', project, params.yes, {
      step: `Rebase the pushed branch ${thread.branch} onto ${shortRef(base)}, then push it with --force-with-lease`,
      remote: project.remote,
      lost: `the commits of ${thread.branch} on ${project.remote} get new ids, so anyone who built on them must rebase too. If someone pushed to ${thread.branch} since the last fetch, the push stops.`,
      git: [`git rebase ${shortRef(base)}`, `git push --force-with-lease=${branchRefName}:${shortSha(lease)} ${project.remote} ${thread.branch}`],
      ok: 'Rebase and push',
    });
  }
  const before = await headOf(git);
  const rebased = await git.attempt(['rebase', '-q', base]);
  if (rebased.kind === 'failed') await stopOnConflict(git, ['rebase', '--abort'], `Rebasing ${thread.branch} onto ${shortRef(base)}`, rebased.stderr);
  const after = await headOf(git);
  const undoStep: UndoStep = { kind: 'head-moved', branch: thread.branch, before, after, mode: 'keep' };
  const done = `Rebased ${thread.branch} onto ${shortRef(base)}.`;
  if (lease === null) return stepDone(done, saveUndo(deps, project.id, thread.id, undoStep));
  const pushed = await git.attempt(['push', `--force-with-lease=${branchRefName}:${lease}`, project.remote, `${branchRefName}:${branchRefName}`], remoteTimeoutMs);
  if (pushed.kind === 'failed') {
    const undo = saveUndo(deps, project.id, thread.id, undoStep);
    return { result: 'failed', message: [done, `The push with --force-with-lease failed: ${firstErrorLine(pushed.stderr)}`, undoLine(undo)].join('\n') };
  }
  deps.store.dropUndo(project.id);
  return stepDone(`${done}\nPushed it to ${project.remote} with --force-with-lease.`);
});

export type RevertParams = { commit: string; thread?: number } & Call;

export function parseRevert(args: readonly string[], call: Call): Parsed<RevertParams> {
  const [commitId, thread, ...extra] = args;
  if (commitId === undefined || extra.length > 0) return { ok: false, problem: 'Give the <commit>, then one <thread> at most.' };
  if (!/^[0-9a-f]{4,64}$/i.test(commitId)) return { ok: false, problem: `${commitId} is not a commit id.` };
  const number = threadNumber(thread);
  if (!number.ok) return number;
  return { ok: true, params: { ...call, commit: commitId.toLowerCase(), ...(number.params === undefined ? {} : { thread: number.params }) } };
}

export const revert = stepped(async (params: RevertParams, deps: Deps) => {
  const on = onThread(deps.store, deps, params, params.thread);
  const { thread, project, git } = on;
  const sha = await commitOf(git, params.commit);
  if (sha === null) refuse(`There is no commit ${params.commit}.`);
  if ((await git.attempt(['merge-base', '--is-ancestor', sha, 'HEAD'])).kind !== 'ok') refuse(`The commit ${shortSha(sha)} is not on ${thread.branch}.`);
  const base = await branchRef(git, project, thread.baseBranch);
  if (base && (await git.attempt(['merge-base', '--is-ancestor', sha, base])).kind === 'ok') {
    refuse(`The commit ${shortSha(sha)} is on the Base branch ${thread.baseBranch}, not only on ${thread.branch}.`);
  }
  const parents = (await git.run(['rev-list', '--parents', '-n', '1', sha])).trim().split(' ');
  if (parents.length > 2) refuse(`The commit ${shortSha(sha)} is a merge; Primum does not revert a merge.`);
  await needBranch(on);
  await needClean(git, thread.branch);
  const before = await headOf(git);
  const reverted = await git.attempt(['revert', '--no-edit', sha]);
  if (reverted.kind === 'failed') await stopOnConflict(git, ['revert', '--abort'], `Reverting ${shortSha(sha)}`, reverted.stderr);
  const after = await headOf(git);
  const undo = saveUndo(deps, project.id, thread.id, { kind: 'head-moved', branch: thread.branch, before, after, mode: 'keep' });
  return stepDone(`Reverted ${shortSha(sha)} on ${thread.branch} with the new commit ${shortSha(after)}.`, undo);
});

const restore = ['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'] as const;
// Without -ff, `git clean` leaves each nested worktree and repo.
const clean = ['clean', '-f', '-d', '--', '.'] as const;
export const discardCommands = [`git ${restore.join(' ')}`, `git ${clean.join(' ')}`];

export const discard = stepped(async (params: PushParams, deps: Deps) => {
  const { thread, project, git } = onThread(deps.store, deps, params, params.thread);
  const changes = await changesOf(git);
  if (changes.files.length === 0) return stepDone(`The Thread ${thread.id} has no uncommitted changes.`);
  refuseLinksIn(thread, changes);
  guard('discard', project, params.yes, {
    step: `Discard the uncommitted changes of the Thread ${thread.id} (${thread.branch})`,
    remote: null,
    lost: `${plural(changes.files.length, 'changed file')}: ${listed(changes.files.map((file) => file.path))}. Git cannot bring them back.`,
    git: discardCommands,
    ok: 'Discard',
  });
  // `git restore` refuses a pathspec that matches no tracked file, as in a repo whose
  // changes are all new files.
  if (changes.files.some((file) => file.code !== '??')) await git.run(restore);
  await git.run(clean);
  return stepDone(`Discarded the changes of ${plural(changes.files.length, 'file')} on ${thread.branch}.`);
});

async function headOf(git: Git): Promise<string> {
  const head = await commitOf(git, 'HEAD');
  if (head === null) refuse('The branch has no commit yet.');
  return head;
}

// A step that moves HEAD acts on the Thread branch only, never on a detached HEAD or on a
// branch the Agent switched to.
async function needBranch({ thread, git }: OnThread): Promise<void> {
  const head = await git.attempt(['symbolic-ref', '-q', 'HEAD']);
  const at = head.kind === 'ok' ? head.stdout.trim() : '';
  if (at === `refs/heads/${thread.branch}`) return;
  refuse(
    [
      `The Thread worktree of the Thread ${thread.id} is not on its branch ${thread.branch}: ${at === '' ? 'its HEAD is detached' : `it is on ${shortRef(at)}`}.`,
      `Switch it back with \`git switch ${thread.branch}\`, then run this again.`,
    ].join('\n'),
  );
}

function refuseLinksIn(thread: Thread, changes: Changes): void {
  refuseOutsideLinks(thread, outsideLinks(realPath(thread.worktree), changes.files.map((file) => file.path)));
}

async function needClean(git: Git, branch: string): Promise<void> {
  const tracked = await git.run(['status', '--porcelain', '--untracked-files=no']);
  if (tracked.trim() !== '') refuse(`${branch} has uncommitted changes. Commit or discard them first.`);
}

async function freshBase({ thread, project, git }: OnThread): Promise<string> {
  const remote = `refs/remotes/${project.remote}/${thread.baseBranch}`;
  if (await commitOf(git, remote)) {
    const fetched = await git.attempt(['fetch', '--quiet', project.remote, `+refs/heads/${thread.baseBranch}:${remote}`], remoteTimeoutMs);
    if (fetched.kind === 'failed') throw new Stop({ result: 'failed', message: `The fetch from ${project.remote} failed: ${firstErrorLine(fetched.stderr)}` });
  }
  const base = await branchRef(git, project, thread.baseBranch);
  if (base === null) refuse(`There is no Base branch ${thread.baseBranch}.`);
  return base;
}

async function stopOnConflict(git: Git, abort: readonly [string, ...string[]], doing: string, stderr: string): Promise<never> {
  const conflicts = (await git.run(['diff', '--name-only', '--diff-filter=U'])).split(/\r?\n/).filter((path) => path !== '');
  await git.attempt(abort);
  if (conflicts.length === 0) throw new Stop({ result: 'failed', message: `${doing} failed: ${firstErrorLine(stderr)}` });
  refuse(`${doing} stops on a conflict in ${listed(conflicts)}. Primum put the branch back as it was.`);
}

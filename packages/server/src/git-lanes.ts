import { branchRef, changesOf, commitOf, firstErrorLine, gitIn, shortRef, type Git } from './git.ts';
import type { GitView, Lane, LaneCommit } from './git-view.ts';
import { Stop, type Deps, type Outcome } from './outcome.ts';
import { isFolder } from './project.ts';
import { gitHostOf } from './pull-request.ts';
import type { Project } from './store.ts';

const fetchTimeoutMs = 120_000;
const ownCommitsMost = 30;
const baseCommitsMost = 8;

// The Git page of one Project. A fetch failure does not stop the page: it shows the
// refs as Primum last knew them, and names the failure (credentials masked).
export async function gitView(deps: Deps, projectId: number, fetch: boolean): Promise<GitView | Outcome> {
  const project = deps.store.projectById(projectId);
  if (!project) return { result: 'refused', message: `There is no Project ${projectId}.` };
  if (!isFolder(project.path)) return { result: 'refused', message: `The Main checkout of ${project.name} is gone: ${project.path}` };
  const git = gitIn(deps, project.path);
  try {
    let fetchProblem: string | null = null;
    if (fetch) {
      const fetched = await git.attempt(['fetch', '--prune', '--quiet', project.remote], fetchTimeoutMs);
      if (fetched.kind === 'failed') fetchProblem = firstErrorLine(fetched.stderr);
    }
    const host = (await gitHostOf(deps, project))?.module.displayName ?? null;
    return { projectId, remote: project.remote, host, fetchProblem, lanes: await lanesOf(deps, project, git) };
  } catch (error) {
    if (error instanceof Stop) return error.outcome;
    throw error;
  }
}

async function lanesOf(deps: Deps, project: Project, git: Git): Promise<Lane[]> {
  const local = (await git.run(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split(/\r?\n/).filter((name) => name !== '');
  const threads = deps.store.listThreads().filter((thread) => thread.projectId === project.id && thread.state !== 'archived');
  const lanes: Lane[] = [];
  const base = project.defaultBranch;
  if (base !== null) lanes.push(await baseLane(git, project, base));
  for (const thread of threads) {
    if (!local.includes(thread.branch)) continue;
    const lane = await branchLane(git, project, thread.branch, thread.baseBranch, 'thread', thread.id);
    if (isFolder(thread.worktree)) {
      const { files, skipped } = await changesOf(gitIn(deps, thread.worktree));
      lane.changes = files;
      lane.skipped = skipped;
    }
    lanes.push(lane);
  }
  const shown = new Set(lanes.map((lane) => lane.branch));
  for (const branch of local) {
    if (!shown.has(branch)) lanes.push(await branchLane(git, project, branch, base, 'branch', null));
  }
  return lanes;
}

async function baseLane(git: Git, project: Project, branch: string): Promise<Lane> {
  const remoteRef = `refs/remotes/${project.remote}/${branch}`;
  const onRemote = (await commitOf(git, remoteRef)) !== null;
  const hasLocal = (await commitOf(git, `refs/heads/${branch}`)) !== null;
  const tip = hasLocal ? `refs/heads/${branch}` : remoteRef;
  const [behind, ahead] = onRemote && hasLocal ? await leftRight(git, remoteRef, tip) : [0, 0];
  return {
    branch,
    role: 'base',
    threadId: null,
    against: onRemote && hasLocal ? shortRef(remoteRef) : null,
    ahead,
    behind,
    pushed: onRemote,
    commits: onRemote || hasLocal ? await commitsOf(git, project, branch, [tip, '-n', String(baseCommitsMost)]) : [],
    changes: null,
    skipped: [],
  };
}

async function branchLane(git: Git, project: Project, branch: string, baseBranch: string | null, role: Lane['role'], threadId: number | null): Promise<Lane> {
  const tip = `refs/heads/${branch}`;
  const against = baseBranch === null ? null : await branchRef(git, project, baseBranch);
  const [behind, ahead] = against === null ? [0, 0] : await leftRight(git, against, tip);
  return {
    branch,
    role,
    threadId,
    against: against === null ? null : shortRef(against),
    ahead,
    behind,
    pushed: (await commitOf(git, `refs/remotes/${project.remote}/${branch}`)) !== null,
    commits: await commitsOf(git, project, branch, [tip, ...(against === null ? [] : ['--not', against]), '-n', String(ownCommitsMost)]),
    changes: null,
    skipped: [],
  };
}

async function leftRight(git: Git, left: string, right: string): Promise<[number, number]> {
  const [onLeft, onRight] = (await git.run(['rev-list', '--left-right', '--count', `${left}...${right}`])).trim().split(/\s+/).map(Number);
  return [onLeft ?? 0, onRight ?? 0];
}

async function commitsOf(git: Git, project: Project, branch: string, range: readonly string[]): Promise<LaneCommit[]> {
  const listed = await git.run(['log', '--format=%H%x1f%h%x1f%s', ...range]);
  const remoteRef = `refs/remotes/${project.remote}/${branch}`;
  const onRemote = (await commitOf(git, remoteRef)) !== null;
  const hasLocal = (await commitOf(git, `refs/heads/${branch}`)) !== null;
  const unpushed = new Set(
    hasLocal ? (await git.run(['rev-list', `refs/heads/${branch}`, ...(onRemote ? ['--not', remoteRef] : []), '-n', '200'])).split(/\r?\n/) : [],
  );
  return listed.split(/\r?\n/).filter((row) => row !== '').map((row) => {
    const [sha = '', short = '', subject = ''] = row.split('\x1f');
    return { sha, short, subject, pushed: onRemote && !unpushed.has(sha) };
  });
}

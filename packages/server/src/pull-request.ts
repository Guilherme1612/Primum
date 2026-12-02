import { execFile } from 'node:child_process';
import { archiveOne, checkArchive, refuseFromInside } from './archive.ts';
import {
  HostFailure, isMergeMethod, mergeMethods, type GitHostModule, type HostContext, type HostResult, type HostRun, type MergeMethod,
  type OpenPullRequest, type PullRequest,
} from './git-host-module.ts';
import { branchRef, commitOf, count, firstErrorLine, gitIn, isRepoVar, shortSha, type Git } from './git.ts';
import { onThread, plural, threadOf, type ThreadOf } from './git-kit.ts';
import { guard, pushBranch } from './git-steps.ts';
import type { Answer } from './http.ts';
import { findProgram } from './launch.ts';
import { refuse, Stop, type Call, type Deps, type Outcome, type Parsed } from './outcome.ts';
import { isFolder } from './project.ts';
import { bodyMost, type PullRequestView } from './pull-request-view.ts';
import type { Project, Thread } from './store.ts';
import { parseThreadRef, readArgs, titleProblem, type ThreadRef } from './thread.ts';
import { saveUndo, undoLine } from './undo.ts';

const hostTimeoutMs = 120_000;

export type GitHost = { module: GitHostModule; repo: string };

// The module that claims the remote of a Project, by the URL as the repo config holds it or
// as git expands it (`insteadOf`); null when none does.
export async function gitHostOf(deps: Deps, project: Project): Promise<GitHost | null> {
  const git = gitIn(deps, project.path);
  const urls: string[] = [];
  for (const args of [['config', '--get', `remote.${project.remote}.url`], ['remote', 'get-url', project.remote]] as const) {
    const found = await git.attempt(args);
    if (found.kind === 'ok') urls.push(found.stdout.trim());
  }
  for (const url of urls) {
    for (const module of deps.hosts) {
      const repo = module.claims(url);
      if (repo !== null) return { module, repo };
    }
  }
  return null;
}

function hostRun(deps: Deps, module: GitHostModule, cwd: string): HostRun {
  const program = findProgram(process.platform === 'win32' ? `${module.cli}.exe` : module.cli);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !isRepoVar(name))), ...module.env };
  return (words, args = [], input) => {
    const started = performance.now();
    const logged = (exit: number | null) => deps.log.write({ event: 'host-cli', host: module.id, sub: words.join(' '), exit, ms: Math.round(performance.now() - started) });
    if (program === undefined) {
      logged(null);
      return Promise.resolve({ kind: 'missing' });
    }
    return new Promise<HostResult>((resolve) => {
      const child = execFile(
        program,
        [...words, ...args],
        { cwd, env, timeout: hostTimeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const exit = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          logged(exit);
          if (!error) resolve({ kind: 'ok', stdout });
          else if (error.code === 'ENOENT') resolve({ kind: 'missing' });
          else resolve({ kind: 'failed', exit, stderr: error.killed ? `${module.cli} did not finish in ${hostTimeoutMs / 1000} s.` : stderr });
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(input ?? '');
    });
  };
}

type OnHost = { host: GitHost; context: HostContext };

function noHost(project: Project): string {
  return `Primum knows no git host for the remote ${project.remote} of ${project.name}, so it has no pull requests.`;
}

async function hostFor(deps: Deps, { thread, project }: ThreadOf): Promise<OnHost | null> {
  const host = await gitHostOf(deps, project);
  return host && { host, context: { run: hostRun(deps, host.module, isFolder(thread.worktree) ? thread.worktree : project.path), repo: host.repo } };
}

async function onHost<T extends ThreadOf>(deps: Deps, on: T): Promise<T & OnHost> {
  const host = await hostFor(deps, on);
  if (!host) refuse(noHost(on.project));
  return { ...on, ...host };
}

async function asked<T>({ host, context }: OnHost, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!(error instanceof HostFailure)) throw error;
    const check = await host.module.check(context);
    throw new Stop({ result: 'failed', message: check.state === 'ready' ? plain(error.message) : check.hint });
  }
}

async function withDone<T>(done: readonly string[], step: () => Promise<T>, next: readonly string[] = []): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!(error instanceof Stop) || error.outcome.result === 'ok') throw error;
    throw new Stop({ ...error.outcome, message: [...done, error.outcome.message, ...next].join('\n') });
  }
}

// Host text reaches terminals, where a control character could start an escape sequence
// (one that sets a Thread's status, say).
function plain(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function plainWithLineBreaks(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

async function pullRequestOf(on: OnHost, thread: Thread): Promise<PullRequest | null> {
  const given = await asked(on, () => on.host.module.pullRequest(on.context, thread.branch));
  if (!given) return null;
  const texts = {
    url: plain(given.url),
    title: plain(given.title),
    body: plainWithLineBreaks(given.body),
    headCommit: plain(given.headCommit),
    approvals: given.approvals.map((login) => plain(login)),
    checks: given.checks.map((check) => ({ ...check, name: plain(check.name) })),
  };
  if (given.state === 'open') return { ...given, ...texts, blocked: given.blocked === null ? null : plain(given.blocked) };
  const found = { ...given, ...texts, endedAt: plain(given.endedAt) };
  const endedInThisThread = Date.parse(found.endedAt) >= Date.parse(thread.createdAt);
  return endedInThisThread ? found : null;
}

function defaultMethod(project: Project, pullRequest: OpenPullRequest): MergeMethod | null {
  const last = project.lastMergeMethod;
  return last !== null && pullRequest.methods.includes(last) ? last : (pullRequest.methods[0] ?? null);
}

export type PrCreateParams = ThreadRef & { title: string; body: string | null; draft: boolean; yes: boolean };

export function parsePrCreate(args: readonly string[], call: Call): Parsed<PrCreateParams> {
  const read = readArgs(args, ['title', 'body'], ['draft', 'yes']);
  if (!read.ok) return read;
  const { positionals, values, flags } = read.params;
  const ref = parseThreadRef(positionals, call);
  if (!ref.ok) return ref;
  const title = values['title'];
  if (title === undefined) return { ok: false, problem: 'Give the title of the pull request with --title <text>.' };
  const problem = titleProblem(title);
  if (problem !== undefined) return { ok: false, problem };
  const body = values['body'] ?? null;
  if (body !== null && body.length > bodyMost) return { ok: false, problem: `A --body is at most ${bodyMost} letters.` };
  return { ok: true, params: { ...ref.params, title: title.trim(), body, draft: flags.has('draft'), yes: flags.has('yes') } };
}

export async function prCreate(params: PrCreateParams, deps: Deps): Promise<Outcome> {
  const on = await onHost(deps, onThread(deps, params));
  const { thread, project, git, host, context } = on;
  const hostName = host.module.displayName;
  const tip = await commitOf(git, `refs/heads/${thread.branch}`);
  if (tip === null) refuse(`There is no local branch ${thread.branch}.`);
  const base = await branchRef(git, project, thread.baseBranch);
  if (base !== null && (await count(git, [tip, '--not', base])) === 0) {
    refuse(`${thread.branch} has no commit that ${thread.baseBranch} does not have. Commit first.`);
  }
  const onRemote = await commitOf(git, `refs/remotes/${project.remote}/${thread.branch}`);
  const unpushed = onRemote === null || (await count(git, [tip, '--not', onRemote])) > 0;
  const found = await pullRequestOf(on, thread);
  const open = found?.state === 'open' ? found : null;
  guard('pr-create', project, params.yes, {
    step: open
      ? `Update the pull request #${open.number} of ${thread.branch} on ${hostName}`
      : `Open a pull request from ${thread.branch} into ${thread.baseBranch} on ${hostName}`,
    remote: project.remote,
    lost: null,
    git: unpushed ? [`git push -u ${project.remote} ${thread.branch}`] : [],
    ok: open ? 'Update pull request' : 'Open pull request',
  });
  const done: string[] = [];
  if (unpushed) {
    const pushed = await pushBranch(deps, on);
    if (pushed !== 'ok') return { result: 'failed', message: `The push failed: ${pushed}` };
    done.push(`Pushed ${thread.branch} to ${project.remote}.`);
  }
  const change = { title: params.title, body: params.body, draft: params.draft };
  const now = await withDone(done, async () => {
    if (open) await asked(on, () => host.module.update(context, open, change));
    else await asked(on, () => host.module.create(context, { branch: thread.branch, base: thread.baseBranch, ...change }));
    return pullRequestOf(on, thread);
  });
  if (now?.state !== 'open') {
    return { result: 'failed', message: [...done, `${hostName} shows no open pull request of ${thread.branch} after the step. Run \`primum pr status ${thread.id}\`.`].join('\n') };
  }
  done.push(`${open ? 'Updated' : 'Opened'} the ${now.draft ? 'draft ' : ''}pull request #${now.number}: ${now.url}`);
  return { result: 'ok', text: done.join('\n') };
}

export async function prStatus(params: ThreadRef, deps: Deps): Promise<Outcome> {
  const on = await onHost(deps, threadOf(deps, params));
  const { thread, project, host } = on;
  const pullRequest = await pullRequestOf(on, thread);
  if (!pullRequest) {
    return { result: 'ok', text: `${thread.branch} has no pull request on ${host.module.displayName} yet. Open one with \`primum pr create ${thread.id} --title <text>\`.` };
  }
  const lines = describe(project, pullRequest);
  if (pullRequest.state !== 'merged') return { result: 'ok', text: lines.join('\n') };
  return settled(lines, await settle(deps, on, pullRequest, params.cwd));
}

function describe(project: Project, pullRequest: PullRequest): string[] {
  const { number, title, url, approvals, checks } = pullRequest;
  const lines = [
    `Pull request #${number}: ${title} (${pullRequest.state === 'open' && pullRequest.draft ? 'open, draft' : pullRequest.state})`,
    url,
    `Approvals: ${approvals.length === 0 ? 'none' : approvals.join(', ')}`,
    `Checks: ${checks.length === 0 ? 'none' : checks.map((check) => `${check.name} ${check.state}`).join(', ')}`,
  ];
  if (pullRequest.state !== 'open') return lines;
  if (pullRequest.blocked !== null) return [...lines, `Blocked: ${pullRequest.blocked}`];
  return [...lines, `Merge methods: ${pullRequest.methods.join(', ')} (default ${defaultMethod(project, pullRequest)})`];
}

export type PrMergeParams = ThreadRef & { method: MergeMethod | null; yes: boolean };

export function parsePrMerge(args: readonly string[], call: Call): Parsed<PrMergeParams> {
  const read = readArgs(args, ['method'], ['yes']);
  if (!read.ok) return read;
  const ref = parseThreadRef(read.params.positionals, call);
  if (!ref.ok) return ref;
  const method = read.params.values['method'] ?? null;
  if (method !== null && !isMergeMethod(method)) return { ok: false, problem: `The --method is one of: ${mergeMethods.join(', ')}.` };
  return { ok: true, params: { ...ref.params, method, yes: read.params.flags.has('yes') } };
}

export async function prMerge(params: PrMergeParams, deps: Deps): Promise<Outcome> {
  const on = await onHost(deps, threadOf(deps, params));
  const { thread, project, host, context } = on;
  const hostName = host.module.displayName;
  const found = await pullRequestOf(on, thread);
  if (found?.state === 'merged') return settled([`The pull request #${found.number} is already merged.`], await settle(deps, on, found, params.cwd));
  if (found?.state !== 'open') refuse(`${thread.branch} has no open pull request on ${hostName}. Open one with \`primum pr create ${thread.id} --title <text>\`.`);
  const pullRequest = found;
  if (pullRequest.blocked !== null) refuse(`The pull request #${pullRequest.number} cannot merge yet: ${pullRequest.blocked}`);
  if (params.method !== null && !pullRequest.methods.includes(params.method)) {
    refuse(`${hostName} does not allow the merge method ${params.method} for the pull request #${pullRequest.number}. It allows: ${pullRequest.methods.join(', ')}.`);
  }
  const method = params.method ?? defaultMethod(project, pullRequest);
  if (method === null) refuse(`${hostName} allows no merge method for the pull request #${pullRequest.number}.`);
  guard('pr-merge', project, params.yes, {
    step: `Merge the pull request #${pullRequest.number} (${thread.branch} into ${thread.baseBranch}) on ${hostName} with ${method}`,
    remote: project.remote,
    lost: null,
    git: [],
    ok: 'Merge',
  });
  await asked(on, () => host.module.merge(context, pullRequest, method));
  deps.store.setProjectLastMergeMethod(project.id, method);
  const merged = `Merged the pull request #${pullRequest.number} with ${method}.`;
  const after = await withDone([merged], () => pullRequestOf(on, thread), [`Run \`primum pr status ${thread.id}\` to finish: it archives the Thread.`]);
  if (after?.state !== 'merged') {
    return {
      result: 'ok',
      text: [
        `${hostName} took the merge of the pull request #${pullRequest.number} with ${method}, but has not merged it yet, as with a merge queue.`,
        `Once it is merged, \`primum pr status ${thread.id}\` archives the Thread.`,
      ].join('\n'),
    };
  }
  return settled([merged], await settle(deps, on, after, params.cwd));
}

type Settled = { lines: string[]; undo?: number };

function settled(first: readonly string[], { lines, undo }: Settled): Outcome {
  const text = [...first, ...lines, ...(undo === undefined ? [] : [undoLine(undo)])].join('\n');
  return undo === undefined ? { result: 'ok', text } : { result: 'ok', text, undo };
}

async function settle(deps: Deps, { thread, project }: ThreadOf, merged: PullRequest, cwd: string): Promise<Settled> {
  const stays = (why: string): Settled => ({ lines: [`The Thread ${thread.id} stays live.`, why] });
  let left: string | undefined;
  try {
    refuseFromInside(thread, cwd);
    const changes = await checkArchive(deps, project, thread);
    if (changes !== null && changes.files.length > 0) {
      return stays(`Its Thread worktree has ${plural(changes.files.length, 'uncommitted change')}. Commit or discard them, then run \`primum thread archive ${thread.id}\`.`);
    }
    const loose = changes === null ? null : await headOnNoBranch(gitIn(deps, thread.worktree));
    if (loose !== null) {
      return stays(`Its Thread worktree is on the commit ${shortSha(loose)}, which no branch holds, so the archive would lose it. Make a branch of it, or discard it, then run \`primum thread archive ${thread.id}\`.`);
    }
    left = await archiveOne(deps, project, thread);
  } catch (error) {
    if (error instanceof Stop && error.outcome.result !== 'ok') return stays(error.outcome.message);
    throw error;
  }
  const archived = `Archived the Thread ${thread.id}: its Agent is stopped and its Thread worktree is removed.${left === undefined ? '' : ` ${left}`}`;
  const branch = await deleteMergedBranch(deps, project, thread.branch, merged);
  return { ...branch, lines: [archived, ...branch.lines] };
}

async function deleteMergedBranch(deps: Deps, project: Project, branch: string, merged: PullRequest): Promise<Settled> {
  const main = gitIn(deps, project.path);
  const tip = await commitOf(main, `refs/heads/${branch}`);
  if (tip === null) return { lines: [] };
  if (tip !== merged.headCommit) {
    return { lines: [`The local branch ${branch} stays: its tip ${shortSha(tip)} is not the merged head ${shortSha(merged.headCommit)}.`] };
  }
  const deleted = await main.attempt(['branch', '-D', branch]);
  if (deleted.kind === 'failed') return { lines: [`The local branch ${branch} stays: ${firstErrorLine(deleted.stderr)}`] };
  const undo = saveUndo(deps, project.id, null, { kind: 'branch-deleted', branch, sha: tip });
  return { lines: [`Deleted the local branch ${branch}.`], undo };
}

async function headOnNoBranch(git: Git): Promise<string | null> {
  const head = await commitOf(git, 'HEAD');
  if (head === null) return null;
  const holders = await git.run(['for-each-ref', '--count=1', `--contains=${head}`, 'refs/heads', 'refs/remotes']);
  return holders.trim() === '' ? head : null;
}

export async function pullRequestView(deps: Deps, threadId: number): Promise<Answer> {
  const thread = deps.store.threadById(threadId);
  const project = thread && deps.store.projectById(thread.projectId);
  if (!thread || !project) return { status: 404, body: { error: `There is no Thread ${threadId}.` } };
  if (!isFolder(project.path)) return { status: 404, body: { error: `The Main checkout of ${project.name} is gone: ${project.path}` } };
  try {
    const on = await hostFor(deps, { thread, project });
    if (!on) return { status: 409, body: { error: noHost(project) } };
    const pullRequest = await pullRequestOf(on, thread);
    const view: PullRequestView = {
      threadId,
      host: on.host.module.displayName,
      branch: thread.branch,
      base: thread.baseBranch,
      pullRequest,
      defaultMethod: pullRequest?.state === 'open' ? defaultMethod(project, pullRequest) : null,
    };
    return { status: 200, body: view };
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return { status: 502, body: { error: 'message' in error.outcome ? error.outcome.message : 'The host step failed.' } };
  }
}

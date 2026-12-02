import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentLaunch, AgentModule } from './agent-module.ts';
import { firstErrorLine, runGit } from './git.ts';
import { findProgram, forThread, terminalSpec } from './launch.ts';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import { findProject, gitMissing, isFolder, setupLine, type NoParams } from './project.ts';
import type { Project, Store, Thread } from './store.ts';
import { terminalIdOfThread, type TerminalSize } from './terminal-protocol.ts';
import { newThreadToken } from './thread-token.ts';

const startSize: TerminalSize = { cols: 120, rows: 30 };
const worktreeAddTimeoutMs = 300_000;

export type ThreadNewParams = { project: string; agent: string; title: string; base?: string; branch?: string };

export function parseThreadNew(args: readonly string[]): Parsed<ThreadNewParams> {
  const read = readOptions(args, ['agent', 'title', 'base', 'branch']);
  if (!read.ok) return read;
  const { positionals, values } = read.params;
  const [project, ...extra] = positionals;
  if (project === undefined || extra.length > 0) return { ok: false, problem: 'Give one <project>.' };
  const { agent, title, base, branch } = values;
  if (agent === undefined) return { ok: false, problem: 'Missing --agent <agent>.' };
  if (title === undefined) return { ok: false, problem: 'Missing --title <title>.' };
  const problem = titleProblem(title);
  if (problem) return { ok: false, problem };
  return {
    ok: true,
    params: {
      project,
      agent,
      title: title.trim(),
      ...(base === undefined ? {} : { base }),
      ...(branch === undefined ? {} : { branch }),
    },
  };
}

export async function threadNew(params: ThreadNewParams, deps: Deps): Promise<Outcome> {
  const { store, log, home, host, modules } = deps;
  const project = findProject(store, params.project);
  if ('result' in project) return project;
  const agent = findModule(modules, params.agent);
  if ('result' in agent) return agent;
  const program = findProgram(agent.command);
  if (!program) return notInstalled(agent);
  if (!isFolder(project.path)) return { result: 'refused', message: `The Main checkout of ${project.name} is gone: ${project.path}` };

  const refs = await branchRefs(deps, project);
  if ('result' in refs) return refs;

  const baseBranch = params.base ?? project.defaultBranch;
  if (baseBranch === null) {
    return { result: 'refused', message: `Primum does not know the default branch of ${project.name}. Give --base <branch>.` };
  }
  const remoteBase = `${project.remote}/${baseBranch}`;
  const start = refs.remote.has(baseBranch) ? remoteBase : refs.local.has(baseBranch) ? baseBranch : undefined;
  if (start === undefined) return { result: 'refused', message: `The Base branch ${baseBranch} is not in ${project.name}.` };

  let branch: string;
  let gitArgs: (path: string) => [string, ...string[]];
  let kind: 'new' | 'existing';
  if (params.branch !== undefined) {
    branch = params.branch;
    const format = await runGit(log, project.path, ['check-ref-format', '--branch', branch]);
    if (format.kind === 'missing') return gitMissing;
    if (format.kind === 'failed') return { result: 'refused', message: `${branch} is not a valid branch name.` };
    if (refs.local.has(branch)) {
      kind = 'existing';
      gitArgs = (path) => ['worktree', 'add', path, branch];
    } else if (refs.remote.has(branch)) {
      kind = 'existing';
      gitArgs = (path) => ['worktree', 'add', '--track', '-b', branch, path, `${project.remote}/${branch}`];
    } else {
      kind = 'new';
      gitArgs = (path) => ['worktree', 'add', '--no-track', '-b', branch, path, start];
    }
  } else {
    branch = freeBranchName(slug(params.title), refs);
    kind = 'new';
    gitArgs = (path) => ['worktree', 'add', '--no-track', '-b', branch, path, start];
  }

  const live = store.liveThreadOnBranch(project.id, branch);
  if (live) {
    return {
      result: 'refused',
      message: `The branch ${branch} already has the Live thread ${live.id} (${live.title}). A branch has one Live thread at most.`,
    };
  }

  const worktree = freeFolder(join(home, 'worktrees', pathPart(project.name), pathPart(branch)), store);
  const agentSession = randomUUID();
  const setup = project.setupConfirmed ? project.setupCommand : null;
  const spec = terminalSpec({
    module: agent,
    program,
    args: agent.startArgs(agentLaunch(deps, agent, agentSession, worktree)),
    worktree,
    setup,
    size: startSize,
    bin: dirname(deps.primum),
  });
  if ('problem' in spec) return { result: 'refused', message: spec.problem };

  mkdirSync(join(worktree, '..'), { recursive: true });
  const added = await runGit(log, project.path, gitArgs(worktree), worktreeAddTimeoutMs);
  if (added.kind === 'missing') return gitMissing;
  if (added.kind === 'failed') {
    // git makes a new branch before it checks the folder, so a failed add leaves it behind.
    if (kind === 'new') await deleteNewBranch(deps, project, branch, start);
    return worktreeRefusal(project, branch, added.stderr);
  }

  const token = newThreadToken();
  const thread = store.addThread({
    projectId: project.id,
    agent: agent.id,
    title: params.title,
    branch,
    baseBranch,
    worktree: realpathSync.native(worktree),
    agentSession,
    tokenHash: token.hash,
  });
  const lines = [
    `Started the Thread ${thread.id} with ${agent.displayName} on ${kind === 'new' ? `the new branch ${branch} from ${baseBranch}` : `the branch ${branch}`}.`,
    `  worktree: ${thread.worktree}`,
    `  setup command: ${setup === null ? setupLine(project) : `${setup} (it runs first, in the terminal)`}`,
  ];
  try {
    await host.start(terminalIdOfThread(thread.id), forThread({ ...spec, cwd: thread.worktree }, thread.id, token.token));
  } catch (error) {
    store.setThreadState(thread.id, 'stopped');
    return {
      result: 'failed',
      message: [
        ...lines.slice(1),
        `Primum made the Thread ${thread.id}, but its Agent did not start: ${error instanceof Error ? error.message : String(error)}`,
        `Run \`primum thread resume ${thread.id}\` to try again.`,
      ].join('\n'),
    };
  }
  return { result: 'ok', text: lines.join('\n') };
}

// The Thread a Command acts on: the one it names, else the one its call comes from.
export type ThreadRef = { thread?: number } & Call;

export function parseThreadRef(args: readonly string[], call: Call): Parsed<ThreadRef> {
  const [thread, ...extra] = args;
  if (extra.length > 0) return { ok: false, problem: 'Give one <thread> at most.' };
  if (thread === undefined) return { ok: true, params: call };
  if (!/^[1-9][0-9]{0,15}$/.test(thread)) return { ok: false, problem: `${thread} is not a Thread number. Run \`primum thread list\` to see them.` };
  return { ok: true, params: { thread: Number(thread), ...call } };
}

export async function threadStop(ref: ThreadRef, { store, host, statuses }: Deps): Promise<Outcome> {
  const thread = findThread(store, ref);
  if ('result' in thread) return thread;
  const terminal = terminalIdOfThread(thread.id);
  const wasRunning = (await host.state(terminal))?.running === true;
  store.setThreadState(thread.id, 'stopped');
  if (wasRunning) await host.stop(terminal);
  statuses.reset(thread.id);
  return {
    result: 'ok',
    text: wasRunning ? `Stopped the Agent of the Thread ${thread.id}.` : `The Agent of the Thread ${thread.id} was not running.`,
  };
}

export async function threadResume(ref: ThreadRef, deps: Deps): Promise<Outcome> {
  const { store, host, modules, statuses } = deps;
  const thread = findThread(store, ref);
  if ('result' in thread) return thread;
  const terminal = terminalIdOfThread(thread.id);
  const running = (await host.state(terminal))?.running === true;
  // An Agent can stop on an error and still run, as on a rate limit; Resume restarts it.
  const stoppedOnError = statuses.waits().some((wait) => wait.threadId === thread.id && wait.card.kind === 'error');
  if (running && !stoppedOnError) return { result: 'refused', message: `The Agent of the Thread ${thread.id} is already running.` };
  const agent = findModule(modules, thread.agent);
  if ('result' in agent) return agent;
  const program = findProgram(agent.command);
  if (!program) return notInstalled(agent);
  if (!isFolder(thread.worktree)) {
    return { result: 'refused', message: `The Thread worktree of the Thread ${thread.id} is gone: ${thread.worktree}` };
  }
  const spec = terminalSpec({
    module: agent,
    program,
    args: agent.resumeArgs(agentLaunch(deps, agent, thread.agentSession, thread.worktree)),
    worktree: thread.worktree,
    setup: null,
    size: startSize,
    bin: dirname(deps.primum),
  });
  if ('problem' in spec) return { result: 'refused', message: spec.problem };
  if (running) {
    store.setThreadState(thread.id, 'stopped');
    await host.stop(terminal);
  }
  const token = newThreadToken();
  const started = await host.start(terminal, forThread(spec, thread.id, token.token));
  if (started === 'running') return { result: 'refused', message: `The Agent of the Thread ${thread.id} is already running.` };
  store.setThreadTokenHash(thread.id, token.hash);
  store.setThreadState(thread.id, 'running');
  statuses.reset(thread.id);
  return { result: 'ok', text: `Resumed the Thread ${thread.id} with ${agent.displayName}.` };
}

export async function stopAll(_params: NoParams, { store, host, statuses }: Deps): Promise<Outcome> {
  const running = (await host.list()).filter((terminal) => terminal.running);
  const threads = store.listThreads().filter((thread) => thread.state === 'running');
  for (const thread of threads) store.setThreadState(thread.id, 'stopped');
  await Promise.all(running.map((terminal) => host.stop(terminal.id)));
  for (const thread of threads) statuses.reset(thread.id);
  const count = running.length;
  return { result: 'ok', text: count === 0 ? 'No Agent was running.' : `Stopped ${count} ${count === 1 ? 'Agent' : 'Agents'}.` };
}

export type ThreadListParams = { project?: string };

export function parseThreadList(args: readonly string[]): Parsed<ThreadListParams> {
  const [project, ...extra] = args;
  if (extra.length > 0 || project?.startsWith('-')) return { ok: false, problem: 'Give one <project> at most.' };
  return { ok: true, params: project === undefined ? {} : { project } };
}

export async function threadList({ project }: ThreadListParams, { store, host }: Deps): Promise<Outcome> {
  const only = project === undefined ? undefined : findProject(store, project);
  if (only && 'result' in only) return only;
  const threads = store.listThreads().filter((thread) => !only || thread.projectId === only.id);
  if (threads.length === 0) return { result: 'ok', text: 'No Threads yet. Start one with: primum thread new <project> --agent <agent> --title <title>' };
  const running = new Set((await host.list()).filter((terminal) => terminal.running).map((terminal) => terminal.id));
  const projectName = (id: number) => store.projectById(id)?.name ?? '?';
  const rows = [
    ['ID', 'PROJECT', 'AGENT', 'STATE', 'STATUS', 'BRANCH', 'TITLE'],
    ...threads.map((thread) => [
      String(thread.id),
      projectName(thread.projectId),
      thread.agent,
      running.has(terminalIdOfThread(thread.id)) ? 'running' : thread.state === 'running' ? 'exited' : thread.state,
      thread.status ?? '-',
      thread.branch,
      thread.title,
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)));
  const text = rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  '));
  return { result: 'ok', text: text.join('\n') };
}

export function readOptions(
  args: readonly string[],
  names: readonly string[],
): Parsed<{ positionals: string[]; values: Partial<Record<string, string>> }> {
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      options: Object.fromEntries(names.map((name) => [name, { type: 'string' as const }])),
      allowPositionals: true,
      strict: true,
    });
    return { ok: true, params: { positionals, values: values as Partial<Record<string, string>> } };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

function titleProblem(title: string): string | undefined {
  const trimmed = title.trim();
  if (trimmed === '') return 'The --title is empty.';
  if (trimmed.length > 200) return 'The --title is longer than 200 letters.';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'A --title cannot hold a line break or a tab.';
  return undefined;
}

function agentLaunch({ home, primum }: Deps, agent: AgentModule, sessionId: string, worktree: string): AgentLaunch {
  const launch = { sessionId, worktree, primum, launchFolder: join(home, 'agents', agent.id) };
  const files = Object.entries(agent.launchFiles?.(launch) ?? {});
  if (files.length > 0) mkdirSync(launch.launchFolder, { recursive: true });
  for (const [name, content] of files) writeFileSync(join(launch.launchFolder, name), content);
  return launch;
}

function findModule(modules: readonly AgentModule[], id: string): AgentModule | Outcome {
  return modules.find((module) => module.id === id) ?? {
    result: 'refused',
    message: `There is no Agent ${id}. Pick one of: ${modules.map((module) => module.id).join(', ')}.`,
  };
}

function notInstalled(agent: AgentModule): Outcome {
  return {
    result: 'refused',
    message: `Primum cannot find ${agent.displayName}: there is no ${agent.command} on the PATH. Install it, then run this again.`,
  };
}

// An Agent's reach is its own Thread: it may name only that one, and with no <thread>
// its call acts on that one. An archived Thread is read-only, so no Command acts on it.
export function findThread(store: Store, ref: ThreadRef): Thread | Outcome {
  const { caller, cwd } = ref;
  let { thread } = ref;
  if (caller.kind === 'thread') {
    if (thread !== undefined && thread !== caller.threadId) {
      return {
        result: 'refused',
        message: `An Agent's reach is its own Thread: the Agent of the Thread ${caller.threadId} cannot act on the Thread ${thread}.`,
      };
    }
    thread = caller.threadId;
  }
  if (thread !== undefined) {
    const found = store.threadById(thread);
    if (!found) return { result: 'refused', message: `There is no Thread ${thread}. Run \`primum thread list\` to see them.` };
    if (found.state === 'archived') return { result: 'refused', message: `The Thread ${thread} is archived; it is read-only.` };
    return found;
  }
  const here = realPath(cwd);
  const found = store.listThreads().find((candidate) => candidate.state !== 'archived' && isInside(here, candidate.worktree));
  return found ?? { result: 'usage', message: 'Give the <thread>, or run this inside a Thread worktree.' };
}

export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

const fold = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);

export function isInside(path: string, folder: string): boolean {
  const rel = relative(fold(folder), fold(path));
  return rel.split(sep)[0] !== '..' && !isAbsolute(rel);
}

function samePath(a: string, b: string): boolean {
  return fold(resolve(a)) === fold(resolve(b));
}

type BranchRefs = { local: Set<string>; remote: Set<string> };

async function branchRefs({ log }: Deps, project: Project): Promise<BranchRefs | Outcome> {
  const remotePrefix = `refs/remotes/${project.remote}/`;
  const listed = await runGit(log, project.path, ['for-each-ref', '--format=%(refname)', 'refs/heads', remotePrefix]);
  if (listed.kind === 'missing') return gitMissing;
  if (listed.kind === 'failed') return { result: 'failed', message: `git for-each-ref failed: ${firstErrorLine(listed.stderr)}` };
  const refs: BranchRefs = { local: new Set(), remote: new Set() };
  for (const ref of listed.stdout.split(/\r?\n/)) {
    if (ref.startsWith('refs/heads/')) refs.local.add(ref.slice('refs/heads/'.length));
    else if (ref.startsWith(remotePrefix) && ref !== `${remotePrefix}HEAD`) refs.remote.add(ref.slice(remotePrefix.length));
  }
  return refs;
}

// Deletes the branch only while it still points at its start, so a branch someone else made
// in the meantime stays.
async function deleteNewBranch({ log }: Deps, project: Project, branch: string, start: string): Promise<void> {
  const sha = await runGit(log, project.path, ['rev-parse', '--verify', '--quiet', `${start}^{commit}`]);
  if (sha.kind === 'ok') await runGit(log, project.path, ['update-ref', '-d', `refs/heads/${branch}`, sha.stdout.trim()]);
}

function worktreeRefusal(project: Project, branch: string, stderr: string): Outcome {
  const used = /is already (?:used by worktree|checked out) at '([^']+)'/.exec(stderr)?.[1];
  if (used !== undefined) {
    const inMain = samePath(realPath(used), project.path);
    return {
      result: 'refused',
      message: inMain
        ? `The branch ${branch} is checked out in the Main checkout (${project.path}). Switch the Main checkout to another branch, or pick another branch.`
        : `The branch ${branch} is checked out in another worktree (${resolve(used)}). Pick another branch.`,
    };
  }
  return { result: 'failed', message: `git worktree add failed: ${firstErrorLine(stderr)}` };
}

function slug(title: string): string {
  const words = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = words.slice(0, 40).replace(/-+$/, '');
  return cut === '' ? 'thread' : cut;
}

function freeBranchName(name: string, refs: BranchRefs): string {
  const taken = (candidate: string) => refs.local.has(candidate) || refs.remote.has(candidate);
  if (!taken(name)) return name;
  let suffix = 2;
  while (taken(`${name}-${suffix}`)) suffix += 1;
  return `${name}-${suffix}`;
}

// One folder name from a branch or Project name: `/` and the letters Windows does not
// allow in a file name become `-`, and a name Windows keeps for a device (CON, nul.txt)
// gets a `_` in front.
export function pathPart(name: string): string {
  const part = name.replace(/[/\\<>:"|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '');
  if (part === '') return '-';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(part) ? `_${part}` : part;
}

function freeFolder(path: string, store: Store): string {
  const stored = new Set(store.listThreads().map((thread) => fold(thread.worktree)));
  const taken = (candidate: string) => existsSync(candidate) || stored.has(fold(join(realPath(dirname(candidate)), basename(candidate))));
  if (!taken(path)) return path;
  let suffix = 2;
  while (taken(`${path}-${suffix}`)) suffix += 1;
  return `${path}-${suffix}`;
}

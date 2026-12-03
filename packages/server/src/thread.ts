import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentLaunch, AgentModule, AgentNotice } from './agent-module.ts';
import { readAgent } from './agent-version.ts';
import { checkBranchName, commitOf, firstErrorLine, gitIn, type Git } from './git.ts';
import { findProgram, forThread, terminalSpec } from './launch.ts';
import { refuse, Stop, type Call, type Deps, type Outcome, type Parsed } from './outcome.ts';
import { findProject, isFolder, setupLine, type NoParams } from './project.ts';
import type { Project, Store, Thread } from './store.ts';
import { terminalIdOfThread, threadIdOfTerminal, type TerminalSize } from './terminal-protocol.ts';
import { newThreadToken } from './thread-token.ts';

const startSize: TerminalSize = { cols: 120, rows: 30 };
const worktreeAddTimeoutMs = 300_000;

export type ThreadNewParams = { project: string; agent: string; title: string; base?: string; branch?: string };

export function parseThreadNew(args: readonly string[]): Parsed<ThreadNewParams> {
  const read = readArgs(args, ['agent', 'title', 'base', 'branch']);
  if (!read.ok) return read;
  const { positionals, values } = read.params;
  const [project, ...extra] = positionals;
  if (project === undefined || extra.length > 0) return { ok: false, problem: 'Give one <project>.' };
  const { agent, title, base, branch } = values;
  if (agent === undefined) return { ok: false, problem: 'Missing --agent <agent>.' };
  if (title === undefined) return { ok: false, problem: 'Missing --title <title>.' };
  const problem = titleProblem(title, 'The --title');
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
  const { store, home, host, modules } = deps;
  const project = findProject(store, params.project);
  const agent = findModule(modules, params.agent);
  const program = await programOf(agent, deps);
  if (!isFolder(project.path)) return { result: 'refused', message: `The Main checkout of ${project.name} is gone: ${project.path}` };

  const git = gitIn(deps, project.path);
  const refs = await branchRefs(git, project);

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
    await checkBranchName(git, branch);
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
  // Where the file system ignores letter case, git reads MAIN as the branch main. The add
  // then fails, and `deleteNewBranch` would delete the branch that was there.
  if (kind === 'new' && (await commitOf(git, `refs/heads/${branch}`)) !== null) {
    refuse(`git reads the branch name ${branch} as a branch that is already there. Give another --branch.`);
  }

  const live = store.liveThreadOnBranch(project.id, branch);
  if (live) {
    return {
      result: 'refused',
      message: `The branch ${branch} already has the Live thread ${live.id} (${live.title}). A branch has one Live thread at most.`,
    };
  }

  const root = deps.settings.current().worktreeFolder ?? join(home, 'worktrees');
  const worktree = freeFolder(join(root, pathPart(project.name), pathPart(branch)), store);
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

  const notice = beforeStart(agent, deps);
  try {
    mkdirSync(join(worktree, '..'), { recursive: true });
  } catch (error) {
    return { result: 'failed', message: `Primum cannot make the folder of the Thread worktree, ${worktree}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const added = await git.attempt(gitArgs(worktree), worktreeAddTimeoutMs);
  if (added.kind === 'failed') {
    // git makes a new branch before it checks the folder, so a failed add leaves it behind.
    if (kind === 'new') await deleteNewBranch(git, branch, start);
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
    ...(notice ? [notice.text] : []),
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
  return { result: 'ok', text: lines.join('\n'), ...(notice ? { notice: notice.text } : {}) };
}

// The Thread a Command acts on: the one it names, else the one its call comes from.
export type ThreadRef = { thread?: number } & Call;

export function parseThreadRef(args: readonly string[], call: Call): Parsed<ThreadRef> {
  const [thread, ...extra] = args;
  if (extra.length > 0) return { ok: false, problem: 'Give one <thread> at most.' };
  if (thread === undefined) return { ok: true, params: call };
  const number = threadNumber(thread);
  return number.ok ? { ok: true, params: { thread: number.params, ...call } } : number;
}

export function threadNumber(text: string): Parsed<number> {
  if (!/^[1-9][0-9]{0,15}$/.test(text)) return { ok: false, problem: `${text} is not a Thread number. Run \`primum thread list\` to see them.` };
  return { ok: true, params: Number(text) };
}

export type ThreadRenameParams = ThreadRef & { title: string };

export function parseThreadRename(args: readonly string[], call: Call): Parsed<ThreadRenameParams> {
  const [first, second, ...extra] = args;
  if (first === undefined || extra.length > 0) return { ok: false, problem: 'Give the new <title>, after the <thread> when you name one.' };
  const named = second === undefined ? undefined : threadNumber(first);
  if (named && !named.ok) return named;
  const title = second ?? first;
  const problem = titleProblem(title, 'The <title>');
  if (problem) return { ok: false, problem };
  return { ok: true, params: { ...call, ...(named ? { thread: named.params } : {}), title: title.trim() } };
}

export function threadRename({ title, ...ref }: ThreadRenameParams, { store }: Deps): Outcome {
  const thread = findThread(store, ref);
  store.renameThread(thread.id, title);
  return { result: 'ok', text: `Renamed the Thread ${thread.id} to "${title}".` };
}

export type ThreadPinParams = ThreadRef & { pinned: boolean };

export function parseThreadPin(args: readonly string[], call: Call): Parsed<ThreadPinParams> {
  const ref = parseThreadRef(args.filter((arg) => arg !== '--off'), call);
  return ref.ok ? { ok: true, params: { ...ref.params, pinned: !args.includes('--off') } } : ref;
}

export function threadPin({ pinned, ...ref }: ThreadPinParams, { store }: Deps): Outcome {
  const thread = findThread(store, ref);
  if (thread.pinned === pinned) return { result: 'ok', text: `The Thread ${thread.id} is ${pinned ? 'already' : 'not'} pinned.` };
  store.setThreadPinned(thread.id, pinned);
  return { result: 'ok', text: `${pinned ? 'Pinned' : 'Unpinned'} the Thread ${thread.id}.` };
}

export async function threadStop(ref: ThreadRef, { store, host, statuses }: Deps): Promise<Outcome> {
  const thread = findThread(store, ref);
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
  const terminal = terminalIdOfThread(thread.id);
  const running = (await host.state(terminal))?.running === true;
  // An Agent can stop on an error and still run, as on a rate limit; Resume restarts it.
  const stoppedOnError = statuses.waits().some((wait) => wait.threadId === thread.id && wait.card.kind === 'error');
  if (running && !stoppedOnError) return { result: 'refused', message: `The Agent of the Thread ${thread.id} is already running.` };
  const agent = findModule(modules, thread.agent);
  const program = await programOf(agent, deps);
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
  const notice = beforeStart(agent, deps);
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
  const text = [`Resumed the Thread ${thread.id} with ${agent.displayName}.`, ...(notice ? [notice.text] : [])].join('\n');
  return { result: 'ok', text, ...(notice ? { notice: notice.text } : {}) };
}

// Thread shells stop too, but only the Agents count.
export async function stopAll(_params: NoParams, { store, host, statuses }: Deps): Promise<Outcome> {
  const running = (await host.list()).filter((terminal) => terminal.running);
  const threads = store.listThreads().filter((thread) => thread.state === 'running');
  for (const thread of threads) store.setThreadState(thread.id, 'stopped');
  await Promise.all(running.map((terminal) => host.stop(terminal.id)));
  for (const thread of threads) statuses.reset(thread.id);
  const count = running.filter((terminal) => threadIdOfTerminal(terminal.id) !== undefined).length;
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

export type Args = { positionals: string[]; values: Partial<Record<string, string>>; flags: ReadonlySet<string> };

export function readArgs(args: readonly string[], strings: readonly string[], flags: readonly string[] = []): Parsed<Args> {
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      options: Object.fromEntries([
        ...strings.map((name) => [name, { type: 'string' as const }]),
        ...flags.map((name) => [name, { type: 'boolean' as const }]),
      ]),
      allowPositionals: true,
      strict: true,
    });
    const texts: Args['values'] = {};
    const given = new Set<string>();
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string') texts[name] = value;
      else if (value === true) given.add(name);
    }
    return { ok: true, params: { positionals, values: texts, flags: given } };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

// `label` names the title in the problem, such as `The --title`.
export function titleProblem(title: string, label: string): string | undefined {
  const trimmed = title.trim();
  if (trimmed === '') return `${label} is empty.`;
  if (trimmed.length > 200) return `${label} is longer than 200 letters.`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return `${label} cannot hold a line break or a tab.`;
  return undefined;
}

function agentLaunch({ home, primum }: Deps, agent: AgentModule, sessionId: string, worktree: string): AgentLaunch {
  const launch = { sessionId, worktree, primum, launchFolder: join(home, 'agents', agent.id) };
  const files = Object.entries(agent.launchFiles?.(launch) ?? {});
  if (files.length > 0) mkdirSync(launch.launchFolder, { recursive: true });
  for (const [name, content] of files) writeFileSync(join(launch.launchFolder, name), content);
  return launch;
}

function findModule(modules: readonly AgentModule[], id: string): AgentModule {
  return modules.find((module) => module.id === id) ?? refuse(`There is no Agent ${id}. Pick one of: ${modules.map((module) => module.id).join(', ')}.`);
}

// The Agent's program, when it is on the PATH and new enough. The version read also tells the
// New thread dialog, so an Agent the user updated is offered again.
async function programOf(agent: AgentModule, deps: Deps): Promise<string> {
  const program =
    findProgram(agent.command) ??
    refuse(`Primum cannot find ${agent.displayName}: there is no ${agent.command} on the PATH. Install it, then run this again.`);
  if (!agent.version) return program;
  const tooOld = (await readAgent(deps, agent))?.tooOld;
  if (tooOld) refuse(tooOld);
  return program;
}

function beforeStart(agent: AgentModule, { home, primum, log }: Deps): AgentNotice | undefined {
  const notice = agent.beforeStart?.({ home, primum });
  if (notice) log.write({ event: 'agent-config', agent: agent.id, result: notice.kind });
  return notice;
}

// An Agent's reach is its own Thread: it may name only that one, and with no <thread>
// its call acts on that one. An archived Thread is read-only, so no Command acts on it.
export function findThread(store: Store, ref: ThreadRef): Thread {
  const { caller, cwd } = ref;
  let { thread } = ref;
  if (caller.kind === 'thread') {
    if (thread !== undefined && thread !== caller.threadId) {
      refuse(`An Agent's reach is its own Thread: the Agent of the Thread ${caller.threadId} cannot act on the Thread ${thread}.`);
    }
    thread = caller.threadId;
  }
  if (thread !== undefined) {
    const found = store.threadById(thread);
    if (!found) refuse(`There is no Thread ${thread}. Run \`primum thread list\` to see them.`);
    if (found.state === 'archived') refuse(`The Thread ${thread} is archived; it is read-only.`);
    return found;
  }
  const found = threadAt(store, cwd);
  if (!found) throw new Stop({ result: 'usage', message: 'Give the <thread>, or run this inside a Thread worktree.' });
  return found;
}

// The Thread whose Thread worktree holds `folder`, the deepest one if worktrees nest. The
// folder counts as written and by its real path: `..`, a short name, another letter case or
// a link into a worktree leads inside, and a link out of one keeps the Thread's reach.
export function threadAt(store: Store, folder: string, only: (thread: Thread) => boolean = () => true): Thread | undefined {
  const forms = [resolve(folder), realPath(folder)];
  return store
    .listThreads()
    .filter((thread) => thread.state !== 'archived' && only(thread) && forms.some((form) => isInside(form, thread.worktree)))
    .sort((a, b) => b.worktree.length - a.worktree.length)[0];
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

async function branchRefs(git: Git, project: Project): Promise<BranchRefs> {
  const remotePrefix = `refs/remotes/${project.remote}/`;
  const listed = await git.run(['for-each-ref', '--format=%(refname)', 'refs/heads', remotePrefix]);
  const refs: BranchRefs = { local: new Set(), remote: new Set() };
  for (const ref of listed.split(/\r?\n/)) {
    if (ref.startsWith('refs/heads/')) refs.local.add(ref.slice('refs/heads/'.length));
    else if (ref.startsWith(remotePrefix) && ref !== `${remotePrefix}HEAD`) refs.remote.add(ref.slice(remotePrefix.length));
  }
  return refs;
}

// Deletes the branch only while it still points at its start, so a branch someone else made
// in the meantime stays.
async function deleteNewBranch(git: Git, branch: string, start: string): Promise<void> {
  const sha = await commitOf(git, start);
  if (sha !== null) await git.attempt(['update-ref', '-d', `refs/heads/${branch}`, sha]);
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

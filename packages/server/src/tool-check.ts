import { dirname } from 'node:path';
import type { AgentModule, InstallCommands } from './agent-module.ts';
import { readAgent } from './agent-version.ts';
import type { GitHostModule, HostRun } from './git-host-module.ts';
import { gitHostOf, hostRun } from './git-host.ts';
import { findProgram } from './launch.ts';
import { scrub } from './log.ts';
import type { Deps } from './outcome.ts';
import type { ToolCheck, ToolRow } from './tool-check-view.ts';
import { hostVersion, readVersion } from './tool-version.ts';
import type { ReleaseHost, ReleaseSource } from './update.ts';
import { primumPathState } from './user-path.ts';
import { primumVersion } from './version.ts';

// The Tool check: each tool Primum needs, whether it is there and ready, and how to fix it.
// It reads and never changes anything; the fixes are Commands the page runs (`primum
// sign-in`, `primum path add`) or commands the user copies.

const gitInstall: InstallCommands = { win32: 'winget install --id Git.Git -e --source winget', darwin: 'xcode-select --install', linux: 'sudo apt-get install git' };
// A sign-in check asks the host over the network; a slow network must not hold the page longer.
const checkTimeoutMs = 30_000;

type Row = Pick<ToolRow, 'id' | 'name' | 'version'>;
type Project = { path: string; repo: string };

// The name of a git host CLI's row: its host, then the program name.
export function hostToolName(module: Pick<GitHostModule, 'displayName' | 'cli'>): string {
  return `${module.displayName} CLI (${module.cli})`;
}

// The install command for this system, or the page with its steps.
export function installFor(commands: InstallCommands): string | { page: string } {
  const os = process.platform;
  return os === 'win32' || os === 'darwin' ? commands[os] : commands.linux;
}

export async function toolCheck(deps: Deps, release: ReleaseHost): Promise<ToolCheck> {
  const bin = dirname(deps.primum);
  const path = await primumPathState(bin);
  const [git, agents, hosts] = await Promise.all([gitRow(), Promise.all(deps.modules.map((agent) => agentRow(deps, agent))), hostRows(deps, release)]);
  return { rows: [git, primumRow(bin, path), ...agents, ...hosts], changes: changes(deps, path.line) };
}

function ready(row: Row, text: string | null): ToolRow {
  return { ...row, state: 'ready', text, command: null, fix: null };
}

function missing(row: Row, hint: string, install: string | { page: string }): ToolRow {
  if (typeof install === 'string') return { ...row, state: 'missing', text: hint, command: install, fix: null };
  return { ...row, state: 'missing', text: `${hint} Install it with the steps at ${install.page}.`, command: null, fix: null };
}

async function gitRow(): Promise<ToolRow> {
  const program = findProgram('git');
  if (program === undefined) return missing({ id: 'git', name: 'git', version: null }, 'Primum could not find git on the PATH.', installFor(gitInstall));
  return ready({ id: 'git', name: 'git', version: await readVersion(program, ['--version'], process.env) }, null);
}

function primumRow(bin: string, { on, line }: { on: boolean; line: string | null }): ToolRow {
  const row = { id: 'primum', name: 'primum', version: primumVersion() ?? null };
  if (on) return ready(row, `${bin} is on your PATH.`);
  const text = 'primum is not on your PATH, so a terminal you open outside Primum cannot run it.';
  return { ...row, state: 'off-path', text, command: line, fix: line === null ? 'path-add' : null };
}

async function agentRow(deps: Deps, agent: AgentModule): Promise<ToolRow> {
  const row = { id: agent.id, name: agent.displayName, version: null };
  const read = await readAgent(deps, agent);
  if (read === null) return missing(row, `Primum could not find ${agent.command} on the PATH.`, installFor(agent.install));
  if (read.tooOld === null || !agent.version) return ready({ ...row, version: read.version }, null);
  return { ...row, version: read.version, state: 'too-old', text: read.tooOld, command: agent.version.update, fix: null };
}

// The release host's CLI always, since updates come through it; another host's CLI once a
// Project's remote is on that host.
async function hostRows(deps: Deps, release: ReleaseHost): Promise<ToolRow[]> {
  const claims = await Promise.all(deps.store.listProjects().map(async ({ path, remote }) => ({ path, host: await gitHostOf(deps, { path, remote }) })));
  const projectOn = (module: GitHostModule): Project | null => {
    const claim = claims.find(({ host }) => host?.module.id === module.id);
    return claim?.host ? { path: claim.path, repo: claim.host.repo } : null;
  };
  const shown = deps.hosts
    .map((module) => ({ module, project: projectOn(module), source: module.id === release.module.id ? release.source : null }))
    .filter(({ project, source }) => project !== null || source !== null);
  return await Promise.all(shown.map(({ module, project, source }) => hostRow(deps, module, project, source)));
}

async function hostRow(deps: Deps, module: GitHostModule, project: Project | null, release: ReleaseSource | null): Promise<ToolRow> {
  const start = module.start(findProgram);
  const row = { id: module.cli, name: hostToolName(module), version: start ? await hostVersion(module, start) : null };
  if (start === undefined) return missing(row, `Primum could not find ${module.cli} on the PATH.`, installFor(module.install));
  const run = hostRun(deps, module, project?.path ?? deps.home, checkTimeoutMs);
  try {
    return await hostState(row, module, run, project, release);
  } catch (error) {
    return { ...row, state: 'signed-out', text: plain(error), command: null, fix: 'sign-in' };
  }
}

// A Project on the host: the module's own check that Primum can read its repo. The release
// host: whether the account can read the release repo, which needs a sign-in too.
async function hostState(row: Row, module: GitHostModule, run: HostRun, project: Project | null, release: ReleaseSource | null): Promise<ToolRow> {
  if (project !== null) {
    const check = await module.check({ run, repo: project.repo });
    if (check.state === 'missing') return missing(row, check.hint, check.command ?? installFor(module.install));
    if (check.state === 'signed-out') return { ...row, state: 'signed-out', text: check.hint, command: null, fix: 'sign-in' };
  }
  if (release === null) return ready(row, project === null ? null : `Signed in, and Primum can read ${project.repo}.`);
  const access = await release.access(run);
  if (!access.ok) return { ...row, state: 'signed-out', text: access.hint, command: null, fix: 'sign-in' };
  return ready(row, access.note);
}

function plain(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrub(message, 300).replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

function changes({ home, modules, settings, primum }: Deps, pathLine: string | null): string[] {
  const worktrees = settings.current().worktreeFolder;
  const path =
    pathLine === null
      ? `Your PATH, only when you click Add primum to my PATH: Primum adds ${dirname(primum)} to its end.`
      : 'Your PATH never: the primum row gives the line that puts primum on it.';
  return [
    `The Primum folder, ${home}, holds its settings, its store, its logs, the Thread worktrees and the primum program.`,
    ...(worktrees === null ? [] : [`New Thread worktrees go in ${worktrees}.`]),
    path,
    ...modules.flatMap((agent) => (agent.machineChange === undefined ? [] : [agent.machineChange])),
  ];
}

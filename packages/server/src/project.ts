import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import { firstErrorLine, runGit } from './git.ts';
import { isProjectIcon, projectIcons, type ProjectIcon } from './project-icon.ts';
import { suggestSetupCommand } from './setup-command.ts';
import type { BarSlot, Project, Store } from './store.ts';

export type ProjectAddParams = { path: string };

export function parseProjectAdd(args: readonly string[], { cwd }: Call): Parsed<ProjectAddParams> {
  const [path, ...rest] = args;
  if (path === undefined) return { ok: false, problem: 'Missing <path>, the folder of a clone.' };
  if (path.startsWith('-')) return { ok: false, problem: `Unknown option ${path}.` };
  if (rest.length > 0) return { ok: false, problem: 'Give one <path> only.' };
  return { ok: true, params: { path: resolve(cwd, path) } };
}

export async function projectAdd({ path }: ProjectAddParams, { store, log }: Deps): Promise<Outcome> {
  if (!isFolder(path)) return { result: 'refused', message: `There is no folder at ${path}.` };

  const where = await runGit(log, path, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
  ]);
  if (where.kind === 'missing') return gitMissing;
  if (where.kind === 'failed') {
    return {
      result: 'refused',
      message: `${path} is not a git clone. Add a folder that you cloned from a repo.`,
    };
  }
  const [top, gitDir, commonDir] = where.stdout.split(/\r?\n/);
  if (!top || !gitDir || !commonDir) return { result: 'failed', message: 'git rev-parse did not name the work tree.' };
  if (resolve(gitDir) !== resolve(commonDir)) {
    return {
      result: 'refused',
      message: `${resolve(top)} is a linked worktree. Add its Main checkout instead: ${dirname(resolve(commonDir))}`,
    };
  }

  const mainCheckout = realpathSync.native(resolve(top));
  const known = store.projectByPath(mainCheckout);
  if (known) return { result: 'refused', message: `${mainCheckout} is already the Project ${known.name}.` };

  const remotes = await runGit(log, mainCheckout, ['remote']);
  if (remotes.kind === 'missing') return gitMissing;
  if (remotes.kind === 'failed') return { result: 'failed', message: `git remote failed: ${firstErrorLine(remotes.stderr)}` };
  const names = remotes.stdout.split(/\r?\n/).filter((name) => name !== '');
  const remote = names.includes('origin') ? 'origin' : names[0];
  if (remote === undefined) {
    return {
      result: 'refused',
      message: `${mainCheckout} has no remote, so it is not a clone. Add a folder that you cloned from a repo.`,
    };
  }

  const head = await runGit(log, mainCheckout, ['ls-remote', '--symref', remote, 'HEAD']);
  if (head.kind === 'missing') return gitMissing;
  if (head.kind === 'failed') {
    return {
      result: 'failed',
      message: [
        `Primum could not read the remote ${remote}.`,
        `git: ${firstErrorLine(head.stderr)}`,
        'Sign in to git the usual way, then run this again.',
      ].join('\n'),
    };
  }
  const defaultBranch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head.stdout)?.[1] ?? null;

  const project = store.addProject({
    name: freeName(basename(mainCheckout).replace(/^-+/, '') || 'project', store.projectNames()),
    path: mainCheckout,
    remote,
    defaultBranch,
    setupCommand: suggestSetupCommand(mainCheckout),
  });
  return {
    result: 'ok',
    text: [
      `Added the Project ${project.name}.`,
      `  path: ${project.path}`,
      `  remote: ${project.remote}`,
      `  default branch: ${project.defaultBranch ?? '(unknown)'}`,
      `  setup command: ${setupLine(project)}`,
    ].join('\n'),
  };
}

export type ProjectSetParams =
  | { project: string; setup: { confirm: true } | { command: string | null } }
  | { project: string; askOutward: boolean };

export function parseProjectSet(args: readonly string[]): Parsed<ProjectSetParams> {
  const [project, option, value, ...rest] = args;
  const shape = 'Give the <project>, then --setup "<command>", --confirm-setup, or --ask-outward on|off.';
  if (project === undefined || project.startsWith('-')) return { ok: false, problem: shape };
  if (option === '--confirm-setup' && value === undefined) return { ok: true, params: { project, setup: { confirm: true } } };
  if (option === '--ask-outward' && (value === 'on' || value === 'off') && rest.length === 0) {
    return { ok: true, params: { project, askOutward: value === 'on' } };
  }
  if (option !== '--setup' || value === undefined || rest.length > 0) return { ok: false, problem: shape };
  const command = value.trim();
  if (/[\r\n]/.test(command)) return { ok: false, problem: 'A Setup command is one line.' };
  if (command.length > 1000) return { ok: false, problem: 'A Setup command is at most 1,000 letters.' };
  return { ok: true, params: { project, setup: { command: command === '' ? null : command } } };
}

export function projectSet(params: ProjectSetParams, { store }: Deps): Outcome {
  const found = findProject(store, params.project);
  if ('result' in found) return found;
  if ('askOutward' in params) {
    store.setProjectAskOutward(found.id, params.askOutward);
    return {
      result: 'ok',
      text: params.askOutward
        ? `The Project ${found.name} now asks before each outward step (push, pull request, merge).`
        : `The Project ${found.name} now runs outward steps (push, pull request, merge) without asking.`,
    };
  }
  const { setup } = params;
  const command = 'confirm' in setup ? found.setupCommand : setup.command;
  if ('confirm' in setup && command === null) {
    return {
      result: 'refused',
      message: `The Project ${found.name} has no suggested Setup command. Set one with --setup "<command>".`,
    };
  }
  store.setProjectSetup(found.id, command, true);
  return {
    result: 'ok',
    text: command === null
      ? `The Project ${found.name} has no Setup command now.`
      : `The Project ${found.name} now runs \`${command}\` in each new Thread worktree.`,
  };
}

export function setupLine(project: Project): string {
  if (project.setupCommand === null) return project.setupConfirmed ? 'none' : 'none found';
  if (project.setupConfirmed) return project.setupCommand;
  const name = /^[A-Za-z0-9._-]+$/.test(project.name) ? project.name : `"${project.name}"`;
  return `${project.setupCommand} (suggested; it runs once you confirm it: primum project set ${name} --confirm-setup)`;
}

export type ProjectRenameParams = { project: string; name: string };

export function parseProjectRename(args: readonly string[]): Parsed<ProjectRenameParams> {
  const words = twoWords(args, 'Give the <project> and its new <name>.');
  if (!words.ok) return words;
  const [project, name] = words.params;
  const problem = nameProblem(name);
  return problem ? { ok: false, problem } : { ok: true, params: { project, name: name.trim() } };
}

export function projectRename({ project, name }: ProjectRenameParams, { store }: Deps): Outcome {
  const found = findProject(store, project);
  if ('result' in found) return found;
  if (found.name === name) return { result: 'ok', text: `The Project ${name} already has this name.` };
  if (store.projectByName(name)) return { result: 'refused', message: `There is already a Project named ${name}.` };
  store.renameProject(found.id, name);
  return { result: 'ok', text: `Renamed the Project ${found.name} to ${name}.` };
}

export type ProjectPinParams = { project: string; pinned: boolean };

export function parseProjectPin(args: readonly string[]): Parsed<ProjectPinParams> {
  const rest = args.filter((arg) => arg !== '--off');
  const option = rest.find((arg) => arg.startsWith('-'));
  if (option !== undefined) return { ok: false, problem: `Unknown option ${option}.` };
  const [project, ...extra] = rest;
  if (project === undefined || extra.length > 0) return { ok: false, problem: 'Give one <project>.' };
  return { ok: true, params: { project, pinned: !args.includes('--off') } };
}

export function projectPin({ project, pinned }: ProjectPinParams, { store }: Deps): Outcome {
  const found = findProject(store, project);
  if ('result' in found) return found;
  if (found.pinned === pinned) {
    return { result: 'ok', text: `The Project ${found.name} is ${pinned ? 'already' : 'not'} pinned.` };
  }
  const others = store.listProjects().filter((other) => other.id !== found.id);
  const bar: BarSlot[] = others.map(({ id, pinned }) => ({ id, pinned }));
  bar.splice(others.filter((other) => other.pinned).length, 0, { id: found.id, pinned });
  store.arrangeProjects(bar);
  return { result: 'ok', text: `${pinned ? 'Pinned' : 'Unpinned'} the Project ${found.name}.` };
}

export type ProjectMoveParams = { project: string; position: number };

export function parseProjectMove(args: readonly string[]): Parsed<ProjectMoveParams> {
  const words = twoWords(args, 'Give the <project> and its new <position>.');
  if (!words.ok) return words;
  const [project, position] = words.params;
  if (!/^[1-9][0-9]{0,5}$/.test(position)) {
    return { ok: false, problem: `${position} is not a position. Give a number from 1, the first place in the project bar.` };
  }
  return { ok: true, params: { project, position: Number(position) } };
}

export function projectMove({ project, position }: ProjectMoveParams, { store }: Deps): Outcome {
  const found = findProject(store, project);
  if ('result' in found) return found;
  const projects = store.listProjects();
  const pinnedCount = projects.filter((other) => other.pinned).length;
  const [first, last] = found.pinned ? [1, pinnedCount] : [pinnedCount + 1, projects.length];
  if (position < first || position > last) {
    const range = first === last ? `${first} only` : `${first} to ${last}`;
    const state = found.pinned ? 'pinned' : 'not pinned';
    return { result: 'refused', message: `The Project ${found.name} is ${state}, so its position can be ${range}.` };
  }
  const bar: BarSlot[] = projects.filter((other) => other.id !== found.id).map(({ id, pinned }) => ({ id, pinned }));
  bar.splice(position - 1, 0, { id: found.id, pinned: found.pinned });
  store.arrangeProjects(bar);
  return { result: 'ok', text: `Moved the Project ${found.name} to position ${position}.` };
}

export type ProjectIconParams = { project: string; icon: ProjectIcon };

export function parseProjectIcon(args: readonly string[]): Parsed<ProjectIconParams> {
  const words = twoWords(args, 'Give the <project> and an <icon>.');
  if (!words.ok) return words;
  const [project, icon] = words.params;
  if (!isProjectIcon(icon)) return { ok: false, problem: `There is no icon ${icon}. Pick one of: ${projectIcons.join(', ')}.` };
  return { ok: true, params: { project, icon } };
}

export function projectIcon({ project, icon }: ProjectIconParams, { store }: Deps): Outcome {
  const found = findProject(store, project);
  if ('result' in found) return found;
  store.setProjectIcon(found.id, icon);
  return { result: 'ok', text: `The Project ${found.name} has the icon ${icon}.` };
}

export type NoParams = Record<never, never>;

export function parseNoArgs(args: readonly string[]): Parsed<NoParams> {
  return args.length === 0 ? { ok: true, params: {} } : { ok: false, problem: 'This takes no arguments.' };
}

export function projectList(_params: NoParams, { store }: Deps): Outcome {
  const projects = store.listProjects();
  if (projects.length === 0) return { result: 'ok', text: 'No projects yet. Add one with: primum project add <path>' };
  const rows = [
    ['NAME', 'PINNED', 'ICON', 'DEFAULT BRANCH', 'PATH'],
    ...projects.map((project) => [project.name, project.pinned ? 'yes' : '-', project.icon, project.defaultBranch ?? '-', project.path]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)));
  const text = rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  '));
  return { result: 'ok', text: text.join('\n') };
}

function twoWords(args: readonly string[], problem: string): Parsed<[string, string]> {
  const option = args.find((arg) => arg.startsWith('-'));
  if (option !== undefined) return { ok: false, problem: `Unknown option ${option}.` };
  const [first, second, ...rest] = args;
  if (first === undefined || second === undefined || rest.length > 0) return { ok: false, problem };
  return { ok: true, params: [first, second] };
}

export function findProject(store: Store, name: string): Project | Outcome {
  return store.projectByName(name) ?? {
    result: 'refused',
    message: `There is no Project named ${name}. Run \`primum project list\` to see the names.`,
  };
}

export function nameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return 'The new <name> is empty.';
  if (trimmed.length > 100) return 'The new <name> is longer than 100 letters.';
  if (trimmed.startsWith('-')) return 'A <name> cannot start with -.';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'A <name> cannot hold a line break or a tab.';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(trimmed)) return `A <name> cannot be a name that Windows keeps for a device, such as ${trimmed}.`;
  return undefined;
}

export const gitMissing: Outcome = { result: 'failed', message: 'Primum could not run git. Install git, then run this again.' };

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function freeName(folderName: string, taken: Set<string>): string {
  if (!taken.has(folderName)) return folderName;
  let suffix = 2;
  while (taken.has(`${folderName}-${suffix}`)) suffix += 1;
  return `${folderName}-${suffix}`;
}

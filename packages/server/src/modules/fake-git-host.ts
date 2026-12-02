import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import type { FakeRelease } from '../../test/fake-release.ts';
import type { Sandbox } from '../../test/harness.ts';
import type { MergeMethod } from '../git-host-module.ts';
import { fakeCallsFile, readFakeState, writeFakeState, type FakePullRequest } from './github/fake-state.ts';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const launcherManifest = join(repoRoot, 'cli', 'test-launcher', 'Cargo.toml');
const targetFolder = join(repoRoot, 'cli', 'target');
const windows = process.platform === 'win32';
const launcher = join(targetFolder, 'debug', windows ? 'test-launcher.exe' : 'test-launcher');
const script = join(import.meta.dirname, 'github', 'fake-gh.ts');
const cliName = 'gh';

export function buildFakeHostLauncher(): void {
  execFileSync('cargo', ['build', '--quiet', '--manifest-path', launcherManifest, '--target-dir', targetFolder], { stdio: 'inherit', windowsHide: true });
}

export type FakeBlock = 'review-required' | 'changes-requested' | 'checks-failing' | 'conflicts' | 'behind';

export type FakeCheck = { name: string; state: 'passed' | 'failed' | 'pending' };

export type FakePullRequestChange = { title?: string; approvals?: string[]; checks?: FakeCheck[]; block?: FakeBlock | null; merged?: boolean };

export type FakeHostPullRequest = { number: number; title: string; body: string; draft: boolean; state: 'open' | 'merged' | 'closed' };

export type FakeGitHost = {
  useRemote(clone: string): void;
  set(change: { signedIn?: boolean; methods?: MergeMethod[] }): void;
  updatePullRequest(branch: string, change: FakePullRequestChange): void;
  fail(sub: string, stderr: string, passesFirst?: number): void;
  pullRequestOf(branch: string): FakeHostPullRequest | undefined;
  // Makes `release` the newest published release.
  publishRelease(release: FakeRelease): void;
  calls(): string[][];
  envWithoutCli(): NodeJS.ProcessEnv;
};

// Puts the launcher at `program` (a full path, with `.exe` on Windows); it runs `script`
// with `folder` as its first argument.
export function installLauncher(program: string, script: string, folder: string): void {
  mkdirSync(dirname(program), { recursive: true });
  copyFileSync(launcher, program);
  if (!windows) chmodSync(program, 0o755);
  writeFileSync(join(dirname(program), `${basename(program, '.exe')}.launch`), [process.execPath, script, folder].join('\n'));
}

// Puts `bin` first on the sandbox PATH; gives the PATH variable's name and its old value.
export function prependPath(sandbox: Sandbox, bin: string): { pathKey: string; originalPath: string } {
  const pathKey = Object.keys(sandbox.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const originalPath = sandbox.env[pathKey] ?? '';
  sandbox.env[pathKey] = [bin, originalPath].filter((part) => part !== '').join(delimiter);
  return { pathKey, originalPath };
}

export function installFakeGitHost(sandbox: Sandbox): FakeGitHost {
  const folder = join(sandbox.repos, 'fake-git-host');
  const bin = join(folder, 'bin');
  installLauncher(join(bin, windows ? `${cliName}.exe` : cliName), script, folder);
  writeFileSync(join(folder, fakeCallsFile), '');
  writeFakeState(folder, { signedIn: true, methods: ['merge', 'squash', 'rebase'], rules: [], remote: null, repoUrl: 'https://github.com/primum-test/repo', pullRequests: [], releases: [], fail: null });
  const { pathKey, originalPath } = prependPath(sandbox, bin);

  const update = (change: (state: ReturnType<typeof readFakeState>) => ReturnType<typeof readFakeState>) => writeFakeState(folder, change(readFakeState(folder)));
  const latest = (branch: string) => readFakeState(folder).pullRequests.filter((pr) => pr.branch === branch).at(-1);

  return {
    useRemote(clone) {
      const bare = sandbox.git(clone, ['remote', 'get-url', 'origin']).trim().replaceAll('\\', '/');
      const name = basename(clone).replace(/[^A-Za-z0-9_.-]/g, '-');
      const url = `https://github.com/primum-test/${name}.git`;
      sandbox.git(clone, ['remote', 'set-url', 'origin', url]);
      sandbox.git(sandbox.repos, ['config', '--global', `url.${bare}.insteadOf`, url]);
      update((state) => ({ ...state, remote: bare, repoUrl: url.slice(0, -'.git'.length) }));
    },
    set({ signedIn, methods }) {
      update((state) => ({ ...state, ...(signedIn === undefined ? {} : { signedIn }), ...(methods === undefined ? {} : { methods }) }));
    },
    updatePullRequest(branch, change) {
      const found = latest(branch);
      if (!found) throw new Error(`The fake git host has no pull request of ${branch}.`);
      const fields: Partial<FakePullRequest> = {
        ...(change.title === undefined ? {} : { title: change.title }),
        ...(change.approvals === undefined ? {} : { approvals: change.approvals }),
        ...(change.checks === undefined ? {} : { checks: change.checks.map(({ name, state }) => ({ name, conclusion: state === 'pending' ? null : state === 'passed' ? 'SUCCESS' : 'FAILURE' })) }),
        ...(change.block === undefined ? {} : blockFields(change.block)),
      };
      update((state) => ({
        ...state,
        pullRequests: state.pullRequests.map((pr) => {
          if (pr.number !== found.number) return pr;
          const next = { ...pr, ...fields };
          return change.merged ? { ...next, state: 'MERGED' as const, headRefOid: next.headRefOid ?? tipOf(state.remote, branch), closedAt: new Date().toISOString() } : next;
        }),
      }));
    },
    fail(sub, stderr, passesFirst = 0) {
      update((state) => ({ ...state, fail: { sub, passesFirst, stderr } }));
    },
    pullRequestOf(branch) {
      const found = latest(branch);
      if (!found) return undefined;
      const { number, title, body, draft } = found;
      return { number, title, body, draft, state: found.state === 'OPEN' ? 'open' : found.state === 'MERGED' ? 'merged' : 'closed' };
    },
    publishRelease(release) {
      update((state) => ({ ...state, releases: [...state.releases, release] }));
    },
    calls() {
      return readFileSync(join(folder, fakeCallsFile), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as string[]);
    },
    envWithoutCli() {
      const exe = windows ? `${cliName}.exe` : cliName;
      const git = windows ? 'git.exe' : 'git';
      const kept = originalPath.split(delimiter).filter((part) => part !== '' && !existsSync(join(part, exe)));
      const gitFolder = originalPath.split(delimiter).find((part) => part !== '' && existsSync(join(part, git)));
      if (gitFolder !== undefined && !kept.includes(gitFolder)) {
        // git shares its folder with the host CLI, as in /usr/bin: link git alone.
        const gitOnly = join(folder, 'git-only');
        mkdirSync(gitOnly, { recursive: true });
        if (!existsSync(join(gitOnly, git))) symlinkSync(join(gitFolder, git), join(gitOnly, git));
        kept.push(gitOnly);
      }
      return { [pathKey]: kept.join(delimiter) };
    },
  };
}

function blockFields(block: FakeBlock | null): Partial<FakePullRequest> {
  switch (block) {
    case null:
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '' };
    case 'review-required':
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' };
    case 'changes-requested':
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' };
    case 'checks-failing':
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: '' };
    case 'conflicts':
      return { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', reviewDecision: '' };
    case 'behind':
      return { mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND', reviewDecision: '' };
  }
}

function tipOf(remote: string | null, branch: string): string | null {
  if (remote === null) return null;
  try {
    return execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return null;
  }
}

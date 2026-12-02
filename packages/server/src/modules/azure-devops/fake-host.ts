import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from '../../../test/harness.ts';
import { installLauncher, prependPath } from '../fake-git-host.ts';
import {
  fakeAzCallsFile, fakeAzInFilesFile, readFakeAzState, writeFakeAzState, type FakeAzPullRequest, type FakeAzState, type FakePolicy,
} from './fake-state.ts';

const script = join(import.meta.dirname, 'fake-az.ts');

export type FakeAzChange = { approvals?: string[]; policies?: FakePolicy[]; draft?: boolean; mergeStatus?: string; head?: string };

export type FakeAzureDevOps = {
  // The remote of `clone` becomes `https://dev.azure.com/primum-test/Primum%20App/_git/<name>`, which git rewrites to the bare repo.
  useRemote(clone: string): void;
  set(change: { extension?: boolean; signedIn?: boolean; mergeType?: Record<string, boolean> | null }): void;
  updatePullRequest(branch: string, change: FakeAzChange): void;
  fail(sub: string, stderr: string, passesFirst?: number): void;
  odd(sub: string, stdout: string): void;
  pullRequestOf(branch: string): Pick<FakeAzPullRequest, 'pullRequestId' | 'title' | 'description' | 'isDraft' | 'status'> | undefined;
  calls(): string[][];
  // What each `--in-file` held, in order.
  inFiles(): unknown[];
};

// A fake `az` laid out as the Windows install is: `wbin\az.cmd` on the PATH and `python.exe`
// in the folder above it. Elsewhere `az` itself is on the PATH.
export function installFakeAzureDevOps(sandbox: Sandbox): FakeAzureDevOps {
  const folder = join(sandbox.repos, 'fake-az');
  const bin = join(folder, 'CLI2', process.platform === 'win32' ? 'wbin' : 'bin');
  if (process.platform === 'win32') {
    installLauncher(join(folder, 'CLI2', 'python.exe'), script, folder);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'az.cmd'), '@echo off\r\nrem The fake az: Primum starts the python.exe above this folder.\r\n');
  } else {
    installLauncher(join(bin, 'az'), script, folder);
  }
  writeFileSync(join(folder, fakeAzCallsFile), '');
  writeFileSync(join(folder, fakeAzInFilesFile), '');
  writeFakeAzState(folder, {
    extension: true, signedIn: true, mergeType: null, remote: null, org: 'primum-test', project: 'Primum App', repo: 'app', pullRequests: [], fail: null, odd: null,
  });
  prependPath(sandbox, bin);

  const update = (change: (state: FakeAzState) => FakeAzState) => writeFakeAzState(folder, change(readFakeAzState(folder)));
  const latest = (branch: string) => readFakeAzState(folder).pullRequests.filter((pr) => pr.branch === branch).at(-1);
  const lines = (file: string) =>
    readFileSync(join(folder, file), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => JSON.parse(line));

  return {
    useRemote(clone) {
      const bare = sandbox.git(clone, ['remote', 'get-url', 'origin']).trim().replaceAll('\\', '/');
      const url = `https://dev.azure.com/primum-test/Primum%20App/_git/${readFakeAzState(folder).repo}`;
      sandbox.git(clone, ['remote', 'set-url', 'origin', url]);
      sandbox.git(sandbox.repos, ['config', '--global', `url.${bare}.insteadOf`, url]);
      update((state) => ({ ...state, remote: bare }));
    },
    set(change) {
      update((state) => ({ ...state, ...change }));
    },
    updatePullRequest(branch, change) {
      const found = latest(branch);
      if (!found) throw new Error(`The fake az has no pull request of ${branch}.`);
      const fields: Partial<FakeAzPullRequest> = {
        ...(change.approvals === undefined ? {} : { reviewers: change.approvals.map((uniqueName) => ({ uniqueName, vote: 10 })) }),
        ...(change.policies === undefined ? {} : { policies: change.policies }),
        ...(change.draft === undefined ? {} : { isDraft: change.draft }),
        ...(change.mergeStatus === undefined ? {} : { mergeStatus: change.mergeStatus }),
        ...(change.head === undefined ? {} : { lastMergeSourceCommit: change.head }),
      };
      update((state) => ({ ...state, pullRequests: state.pullRequests.map((pr) => (pr.pullRequestId === found.pullRequestId ? { ...pr, ...fields } : pr)) }));
    },
    fail(sub, stderr, passesFirst = 0) {
      update((state) => ({ ...state, fail: { sub, passesFirst, stderr } }));
    },
    odd(sub, stdout) {
      update((state) => ({ ...state, odd: { sub, stdout } }));
    },
    pullRequestOf(branch) {
      const found = latest(branch);
      if (!found) return undefined;
      const { pullRequestId, title, description, isDraft, status } = found;
      return { pullRequestId, title, description, isDraft, status };
    },
    calls() {
      return lines(fakeAzCallsFile).map((line) => (Array.isArray(line) ? line.map(String) : []));
    },
    inFiles() {
      return lines(fakeAzInFilesFile);
    },
  };
}

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Ran, type Sandbox } from '../../../test/harness.ts';
import { parseGitView } from '../../git-view.ts';
import { parsePullRequestView } from '../../pull-request-view.ts';
import { installFakeAzureDevOps, type FakeAzureDevOps } from './fake-host.ts';
import { azureDevOps } from './module.ts';

let sandbox: Sandbox;
let host: FakeAzureDevOps;

beforeEach(() => {
  sandbox = makeSandbox();
  host = installFakeAzureDevOps(sandbox);
});

afterEach(async () => {
  const calls = host.calls();
  const inFiles = host.inFiles();
  await sandbox.cleanUp();
  expectNoBypassDeleteTokenOrFile(calls, inFiles);
});

function expectNoBypassDeleteTokenOrFile(calls: string[][], inFiles: unknown[]): void {
  for (const call of calls) {
    expect(call.some((arg) => /^--(bypass-policy|auto-complete|open|status=completed)/.test(arg))).toBe(false);
    expect(call.some((arg) => /^--delete-source-branch(=true)?$/.test(arg))).toBe(false);
    expect(call.slice(0, 2)).not.toEqual(['account', 'get-access-token']);
    expect(call.slice(0, 2)).not.toEqual(['devops', 'login']);
    expect(call.slice(0, 2)).not.toEqual(['extension', 'add']);
    expect(call[0]).not.toBe('login');
    // Azure CLI reads a value that starts with @ as a file; only the body comes in on purpose, through stdin.
    const fileValues = call.filter((arg) => arg !== '--description=@-' && (arg.startsWith('@') || arg.slice(arg.indexOf('=') + 1).startsWith('@')));
    expect(fileValues).toEqual([]);
  }
  for (const body of inFiles) expect(body).toMatchObject({ completionOptions: { deleteSourceBranch: false, bypassPolicy: false } });
}

async function project(): Promise<{ main: string; added: Ran }> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  host.useRemote(clone);
  const added = await sandbox.primum(['project', 'add', clone]);
  expect(added.exitCode).toBe(0);
  return { main: realpathSync.native(clone), added };
}

async function thread(title: string, branch: string): Promise<string> {
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', title]);
  expect(started.exitCode).toBe(0);
  return join(realpathSync.native(sandbox.home), 'worktrees', 'app', branch);
}

function commitFile(worktree: string, name: string, message: string): string {
  writeFileSync(join(worktree, name), `${name}\n`);
  sandbox.git(worktree, ['add', name]);
  sandbox.git(worktree, ['commit', '-q', '-m', message]);
  return sandbox.git(worktree, ['rev-parse', 'HEAD']).trim();
}

async function opened(threadId: number, title: string): Promise<void> {
  const ran = await sandbox.primum(['pr', 'create', String(threadId), '--title', title, '--yes']);
  expect(ran.stderr).toBe('');
  expect(ran.exitCode).toBe(0);
}

async function server(path: string): Promise<{ status: number; body: unknown }> {
  const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() };
}

function plainFailure(ran: Ran): void {
  expect(ran.stderr).not.toMatch(/\n\s+at |Error:|node:internal|packages[\\/]server/);
}

const prUrl = 'https://dev.azure.com/primum-test/Primum%20App/_git/app/pullrequest/1';
const localBranches = (main: string) => sandbox.git(main, ['branch', '--format=%(refname:short)']).split('\n').filter((name) => name !== '');

describe('an Azure DevOps Project', () => {
  test('asks before outward steps from the start; with --yes the pull request opens, and a second call updates it', async () => {
    const { added } = await project();
    expect(added.stdout).toContain('  outward steps: asks first, the default on Azure DevOps (turn it off with primum project set app --ask-outward off)\n');
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');

    const asked = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toBe(
      [
        'Open a pull request from login-fix into main on Azure DevOps: this step asks first.',
        'It runs: git push -u origin login-fix',
        'Run it again with --yes to go on.',
        '',
      ].join('\n'),
    );
    expect(host.pullRequestOf('login-fix')).toBeUndefined();

    const body = 'Fecha a #12 com ç\n"quoted" $(whoami) & echo %PATH% `id`';
    const created = await sandbox.primum(['pr', 'create', '1', '--title', 'Corrige o login ç', '--body', body, '--draft', '--yes']);
    expect(created.stderr).toBe('');
    expect(created.stdout).toBe(`Pushed login-fix to origin.\nOpened the draft pull request #1: ${prUrl}\n`);
    expect(host.pullRequestOf('login-fix')).toEqual({ pullRequestId: 1, title: 'Corrige o login ç', description: body, isDraft: true, status: 'active' });
    expect(host.calls().find(([group, sub, verb]) => `${group} ${sub} ${verb}` === 'repos pr create')).toEqual([
      'repos', 'pr', 'create',
      '--org=https://dev.azure.com/primum-test', '--detect=false', '--output=json', '--project=Primum App', '--repository=app',
      '--source-branch=login-fix', '--target-branch=main', '--title=Corrige o login ç', '--description=@-', '--draft=true',
    ]);

    const updated = await sandbox.primum(['pr', 'create', '1', '--title', 'Corrige o formulário', '--yes']);
    expect(updated.stderr).toBe('');
    expect(updated.stdout).toBe(`Updated the pull request #1: ${prUrl}\n`);
    expect(host.pullRequestOf('login-fix')).toEqual({ pullRequestId: 1, title: 'Corrige o formulário', description: body, isDraft: false, status: 'active' });
    expect(host.calls().filter(([group, sub, verb]) => `${group} ${sub} ${verb}` === 'repos pr create')).toHaveLength(1);

    const hostCalls = sandbox.logLines().filter((entry) => entry['event'] === 'host-cli');
    for (const entry of hostCalls) expect(Object.keys(entry).sort()).toEqual(['event', 'exit', 'host', 'ms', 'sub', 't']);
    expect(hostCalls.map((entry) => entry['sub'])).toContain('repos pr create');
    const logs = JSON.stringify(sandbox.logLines());
    for (const secret of ['Corrige', 'Fecha', 'primum-test', 'Primum App']) expect(logs).not.toContain(secret);
  });

  test('a title that starts with @ never reaches az, and a body that starts with @ stays text', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    writeFileSync(join(worktree, 'notes.txt'), 'the content of a file that must not leave the machine\n');

    const refused = await sandbox.primum(['pr', 'create', '1', '--title', '@notes.txt', '--yes']);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toBe(
      'Pushed login-fix to origin.\nThe Azure CLI reads a --title that starts with @ as the name of a file, so Primum does not pass it. Change it so that it starts with another character.\n',
    );
    plainFailure(refused);
    expect(host.pullRequestOf('login-fix')).toBeUndefined();

    const created = await sandbox.primum(['pr', 'create', '1', '--title', 'Notes', '--body', '@notes.txt', '--yes']);
    expect(created.stderr).toBe('');
    expect(host.pullRequestOf('login-fix')?.description).toBe('@notes.txt');

    const long = await sandbox.primum(['pr', 'create', '1', '--title', 'Notes', '--body', 'x'.repeat(4001), '--yes']);
    expect(long.stderr).toBe('Azure DevOps takes a description of at most 4000 letters; this one has 4001.\n');
  });
});

describe('primum pr status', () => {
  test('prints the approvals and the policies as checks, and the window reads the same pull request', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    const head = commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', {
      approvals: ['ana@primum.invalid'],
      policies: [
        { name: 'Build', status: 'approved', blocking: true },
        { name: 'Work item linking', status: 'rejected', blocking: false },
        { name: 'Comment requirements', status: 'notApplicable', blocking: true },
      ],
    });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toBe(
      [
        'Pull request #1: Fix the login page (open)',
        prUrl,
        'Approvals: ana@primum.invalid',
        'Checks: Build passed, Work item linking failed, Comment requirements skipped',
        'Merge methods: merge, squash, rebase (default merge)',
        '',
      ].join('\n'),
    );

    const read = await server('/threads/1/pr');
    expect(read.status).toBe(200);
    expect(parsePullRequestView(read.body)).toEqual({
      threadId: 1,
      host: 'Azure DevOps',
      branch: 'login-fix',
      base: 'main',
      pullRequest: {
        number: 1,
        url: prUrl,
        title: 'Fix the login page',
        body: '',
        draft: false,
        headCommit: head,
        approvals: ['ana@primum.invalid'],
        checks: [
          { name: 'Build', state: 'passed' },
          { name: 'Work item linking', state: 'failed' },
          { name: 'Comment requirements', state: 'skipped' },
        ],
        state: 'open',
        methods: ['merge', 'squash', 'rebase'],
        blocked: null,
      },
      defaultMethod: 'merge',
    });
    expect(parseGitView((await server('/projects/1/git')).body)?.host).toBe('Azure DevOps');
  });
});

describe('primum pr merge', () => {
  test('with a policy that allows only squash: refuses merge, then completes with squash, the head commit, no bypass and no branch delete', async () => {
    const { main } = await project();
    host.set({ mergeType: { allowNoFastForward: false, allowSquash: true, allowRebase: false, allowRebaseMerge: false } });
    const worktree = await thread('Login fix', 'login-fix');
    const head = commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    expect((await sandbox.primum(['pr', 'status', '1'])).stdout).toContain('Merge methods: squash (default squash)\n');

    const notAllowed = await sandbox.primum(['pr', 'merge', '1', '--method', 'merge', '--yes']);
    expect(notAllowed.exitCode).toBe(1);
    expect(notAllowed.stderr).toBe('Azure DevOps does not allow the merge method merge for the pull request #1. It allows: squash.\n');

    const asked = await sandbox.primum(['pr', 'merge', '1']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toContain('Merge the pull request #1 (login-fix into main) on Azure DevOps with squash: this step asks first.');
    expect(host.inFiles()).toEqual([]);

    const merged = await sandbox.primum(['pr', 'merge', '1', '--yes']);
    expect(merged.stderr).toBe('');
    expect(merged.stdout).toMatch(
      /^Merged the pull request #1 with squash\.\nArchived the Thread 1: its Agent is stopped and its Thread worktree is removed\.\nDeleted the local branch login-fix\.\nUndo: primum undo \d+\n$/,
    );
    expect(host.inFiles()).toEqual([
      { status: 'completed', lastMergeSourceCommit: { commitId: head }, completionOptions: { mergeStrategy: 'squash', deleteSourceBranch: false, bypassPolicy: false } },
    ]);
    const patch = host.calls().find((call) => call.includes('--http-method=PATCH'));
    expect(patch?.slice(0, 2)).toEqual(['devops', 'invoke']);
    expect(patch).toEqual(expect.arrayContaining(['--area=git', '--resource=pullRequests', 'pullRequestId=1', '--api-version=7.1']));
    expect(host.pullRequestOf('login-fix')?.status).toBe('completed');
    expect(existsSync(worktree)).toBe(false);
    expect(localBranches(main)).not.toContain('login-fix');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +archived /m);
  });

  test('refuses a pull request that a blocking policy blocks, though the host would complete it', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', { policies: [{ name: 'Minimum number of reviewers', status: 'rejected', blocking: true }] });

    const blocked = await sandbox.primum(['pr', 'merge', '1', '--yes']);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr).toBe('The pull request #1 cannot merge yet: The policy Minimum number of reviewers is not met.\n');
    expect((await sandbox.primum(['pr', 'status', '1'])).stdout).toContain('Blocked: The policy Minimum number of reviewers is not met.\n');

    host.updatePullRequest('login-fix', { policies: [{ name: 'Build', status: 'running', blocking: true }] });
    expect((await sandbox.primum(['pr', 'merge', '1', '--yes'])).stderr).toBe('The pull request #1 cannot merge yet: The policy Build has not finished.\n');
    host.updatePullRequest('login-fix', { policies: [], mergeStatus: 'conflicts' });
    expect((await sandbox.primum(['pr', 'merge', '1', '--yes'])).stderr).toBe('The pull request #1 cannot merge yet: It has conflicts with main. Merge main in or rebase, then push.\n');
    expect(host.inFiles()).toEqual([]);
    expect(host.pullRequestOf('login-fix')?.status).toBe('active');
  });
});

describe('the az CLI', () => {
  test('without the azure-devops extension: a hint to add it, and no install', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    host.set({ extension: false });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.exitCode).toBe(1);
    expect(status.stderr).toBe('The Azure CLI has no azure-devops extension. Run `az extension add --name azure-devops`, then run this again.\n');
    plainFailure(status);
    expect(host.calls().map((call) => call.slice(0, 2).join(' '))).toEqual(['repos pr', 'extension show']);
  });

  test('not signed in: a hint, not a stack trace', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    host.set({ signedIn: false });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.exitCode).toBe(1);
    expect(status.stderr).toBe('az is not signed in to Azure DevOps. Run `az login`, then run this again.\n');
    plainFailure(status);
  });

  test('an answer in a shape Primum does not know: plain words, not a stack trace', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    const drift = 'az answered in a shape Primum does not know. Update az and its azure-devops extension, then run this again.\n';

    host.odd('repos pr show', JSON.stringify({ pullRequestId: 1, status: 'merging', title: 'Fix the login page' }));
    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.exitCode).toBe(1);
    expect(status.stderr).toBe(drift);
    plainFailure(status);

    host.odd('repos pr list', 'Your CLI is up to date.');
    expect((await sandbox.primum(['pr', 'merge', '1', '--yes'])).stderr).toBe(drift);
    const read = await server('/threads/1/pr');
    expect(read).toEqual({ status: 502, body: { error: drift.trimEnd() } });
  });
});

describe('claims', () => {
  test('takes the remote forms of Azure DevOps and no other', () => {
    expect(azureDevOps.claims('https://dev.azure.com/primum-test/Primum%20App/_git/app')).toBe('dev.azure.com/primum-test/Primum App/app');
    expect(azureDevOps.claims('https://primum-test@dev.azure.com/primum-test/Shop/_git/web')).toBe('dev.azure.com/primum-test/Shop/web');
    expect(azureDevOps.claims('git@ssh.dev.azure.com:v3/primum-test/Shop/web')).toBe('dev.azure.com/primum-test/Shop/web');
    expect(azureDevOps.claims('ssh://git@ssh.dev.azure.com/v3/primum-test/Shop/web')).toBe('dev.azure.com/primum-test/Shop/web');
    expect(azureDevOps.claims('https://primum-test.visualstudio.com/DefaultCollection/Shop/_git/web')).toBe('dev.azure.com/primum-test/Shop/web');
    expect(azureDevOps.claims('primum-test@vs-ssh.visualstudio.com:v3/primum-test/Shop/web')).toBe('dev.azure.com/primum-test/Shop/web');
    for (const other of [
      'https://github.com/primum-test/web.git',
      'https://dev.azure.com/primum-test/Shop/web',
      'https://dev.azure.com.evil.example/primum-test/Shop/_git/web',
      'http://dev.azure.com/primum-test/Shop/_git/web',
      'other@vs-ssh.visualstudio.com:v3/primum-test/Shop/web',
    ]) {
      expect(azureDevOps.claims(other)).toBeNull();
    }
  });
});

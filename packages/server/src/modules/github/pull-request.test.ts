import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Ran, type Sandbox } from '../../../test/harness.ts';
import { parseGitView } from '../../git-view.ts';
import { parsePullRequestView } from '../../pull-request-view.ts';
import { installFakeGitHost, type FakeGitHost } from '../fake-git-host.ts';

let sandbox: Sandbox;
let host: FakeGitHost;

beforeEach(() => {
  sandbox = makeSandbox();
  host = installFakeGitHost(sandbox);
});

afterEach(async () => {
  const calls = host.calls();
  await sandbox.cleanUp();
  expectNoBypassDeleteOrToken(calls);
});

function expectNoBypassDeleteOrToken(calls: string[][]): void {
  for (const call of calls) {
    expect(call).not.toContain('--admin');
    expect(call.some((arg) => /^(-d|--delete-branch)(=|$)/.test(arg))).toBe(false);
    expect(call.some((arg) => /^(-t|--show-token)(=|$)/.test(arg))).toBe(false);
    expect(call.slice(0, 2)).not.toEqual(['auth', 'token']);
  }
}

async function project(serverEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  await sandbox.startServer(serverEnv);
  const clone = sandbox.clone('app');
  host.useRemote(clone);
  const added = await sandbox.primum(['project', 'add', clone]);
  expect(added.exitCode, added.stderr).toBe(0);
  return realpathSync.native(clone);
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

const remoteHead = (branch: string) => sandbox.git(join(sandbox.repos, 'remote.git'), ['rev-parse', `refs/heads/${branch}`]).trim();
const localBranches = (main: string) => sandbox.git(main, ['branch', '--format=%(refname:short)']).split('\n').filter((name) => name !== '');

async function opened(threadId: number, title: string): Promise<void> {
  const ran = await sandbox.primum(['pr', 'create', String(threadId), '--title', title]);
  expect(ran.stderr).toBe('');
  expect(ran.exitCode).toBe(0);
}

async function server(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function plainFailure(ran: Ran): void {
  expect(ran.stderr).not.toMatch(/\n\s+at |Error:|node:internal|packages[\\/]server/);
}

describe('primum pr create', () => {
  test('pushes first, opens a draft, and a second call updates the same pull request', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');

    const empty = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page']);
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain('login-fix has no commit that main does not have. Commit first.');

    const first = commitFile(worktree, 'a.txt', 'First');
    const body = 'Closes #12\n"quoted" $(whoami) & echo %PATH% `id`';
    const created = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page', '--body', body, '--draft']);
    expect(created.stderr).toBe('');
    expect(created.stdout).toBe(
      'Pushed login-fix to origin.\nOpened the draft pull request #1: https://github.com/primum-test/app/pull/1\n',
    );
    expect(remoteHead('login-fix')).toBe(first);
    expect(host.pullRequestOf('login-fix')).toEqual({ number: 1, title: 'Fix the login page', body, draft: true, state: 'open' });

    const second = commitFile(worktree, 'b.txt', 'Second');
    const updated = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login form']);
    expect(updated.stderr).toBe('');
    expect(updated.stdout).toBe('Pushed login-fix to origin.\nUpdated the pull request #1: https://github.com/primum-test/app/pull/1\n');
    expect(remoteHead('login-fix')).toBe(second);
    expect(host.pullRequestOf('login-fix')).toEqual({ number: 1, title: 'Fix the login form', body, draft: false, state: 'open' });
    expect(host.calls().filter(([group, sub]) => group === 'pr' && sub === 'create')).toHaveLength(1);

    const hostCalls = sandbox.logLines().filter((entry) => entry['event'] === 'host-cli');
    expect(hostCalls.length).toBeGreaterThan(0);
    for (const entry of hostCalls) expect(Object.keys(entry).sort()).toEqual(['event', 'exit', 'host', 'ms', 'sub', 't']);
    expect(hostCalls.map((entry) => entry['sub'])).toContain('pr create');
    const logs = JSON.stringify(sandbox.logLines());
    expect(logs).not.toContain('Fix the login');
    expect(logs).not.toContain('Closes #12');
    expect(logs).not.toContain('primum-test');
  });

  test('a Project that asks before outward steps refuses without --yes, with what the Dialog shows', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    expect((await sandbox.primum(['project', 'set', 'app', '--ask-outward', 'on'])).exitCode).toBe(0);

    const asked = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page']);
    expect(asked.exitCode).toBe(1);
    expect(asked.stderr).toBe(
      [
        'Open a pull request from login-fix into main on GitHub: this step asks first.',
        'It runs: git push -u origin login-fix',
        'Run it again with --yes to go on.',
        '',
      ].join('\n'),
    );
    expect(() => remoteHead('login-fix')).toThrow();
    expect(host.pullRequestOf('login-fix')).toBeUndefined();

    const reply = await server('/cli', { argv: ['pr', 'create', '1', '--title', 'Fix the login page'], cwd: sandbox.repos, by: 'click' });
    expect(reply.body).toMatchObject({
      exitCode: 1,
      confirm: {
        step: 'Open a pull request from login-fix into main on GitHub',
        remote: 'origin',
        lost: null,
        git: ['git push -u origin login-fix'],
        ok: 'Open pull request',
        yes: ['--yes'],
      },
    });

    const confirmed = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page', '--yes']);
    expect(confirmed.exitCode).toBe(0);
    expect(host.pullRequestOf('login-fix')?.state).toBe('open');
  });

  test('a host failure after the push still names the push', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    const first = commitFile(worktree, 'a.txt', 'First');
    host.fail('pr create', 'HTTP 502: Bad Gateway (https://api.github.com/graphql)');

    const created = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page']);
    expect(created.exitCode).toBe(1);
    expect(created.stderr).toBe('Pushed login-fix to origin.\ngh pr create failed: HTTP 502: Bad Gateway (https://api.github.com/graphql)\n');
    expect(remoteHead('login-fix')).toBe(first);
    expect(host.pullRequestOf('login-fix')).toBeUndefined();
  });
});

describe('primum pr status', () => {
  test('prints the approvals and checks, and the window reads the same pull request', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    const head = commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', {
      approvals: ['ana', 'rui'],
      checks: [
        { name: 'build', state: 'passed' },
        { name: 'lint', state: 'failed' },
        { name: 'e2e', state: 'pending' },
      ],
    });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toBe(
      [
        'Pull request #1: Fix the login page (open)',
        'https://github.com/primum-test/app/pull/1',
        'Approvals: ana, rui',
        'Checks: build passed, lint failed, e2e pending',
        'Merge methods: merge, squash, rebase (default merge)',
        '',
      ].join('\n'),
    );

    const read = await server('/threads/1/pr');
    expect(read.status).toBe(200);
    expect(parsePullRequestView(read.body)).toEqual({
      threadId: 1,
      host: 'GitHub',
      branch: 'login-fix',
      base: 'main',
      pullRequest: {
        number: 1,
        url: 'https://github.com/primum-test/app/pull/1',
        title: 'Fix the login page',
        body: '',
        draft: false,
        headCommit: head,
        approvals: ['ana', 'rui'],
        checks: [
          { name: 'build', state: 'passed' },
          { name: 'lint', state: 'failed' },
          { name: 'e2e', state: 'pending' },
        ],
        state: 'open',
        methods: ['merge', 'squash', 'rebase'],
        blocked: null,
      },
      defaultMethod: 'merge',
    });
    expect((await server('/threads/9/pr')).status).toBe(404);
    expect(parseGitView((await server('/projects/1/git')).body)?.host).toBe('GitHub');
  });

  test('a pull request merged before the Thread started is not the pull request of the Thread', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    expect((await sandbox.primum(['pr', 'merge', '1'])).stdout).toContain('Archived the Thread 1');

    const again = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Login again', '--branch', 'login-fix']);
    expect(again.stderr).toBe('');
    expect(again.exitCode).toBe(0);

    const status = await sandbox.primum(['pr', 'status', '2']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toBe('login-fix has no pull request on GitHub yet. Open one with `primum pr create 2 --title <text>`.\n');
    expect(parsePullRequestView((await server('/threads/2/pr')).body)?.pullRequest).toBeNull();
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^2 +app +fake +running /m);

    await opened(2, 'Fix the login page again');
    expect(host.pullRequestOf('login-fix')).toMatchObject({ number: 2, state: 'open' });
    expect((await sandbox.primum(['pr', 'status', '2'])).stdout).toContain('Pull request #2: Fix the login page again (open)\n');
  });

  test('a merge in the browser settles a Thread whose Thread worktree folder is gone', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', { merged: true });
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    rmSync(worktree, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toContain('Pull request #1: Fix the login page (merged)\n');
    expect(status.stdout).toContain('Archived the Thread 1');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +archived /m);
  });
});

describe('primum pr merge', () => {
  test('takes only an allowed method, defaults to the last one used, refuses a blocked pull request, then settles the Thread', async () => {
    const main = await project();
    host.set({ methods: ['squash', 'rebase'] });
    const worktree = await thread('Login fix', 'login-fix');
    const head = commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    expect(parsePullRequestView((await server('/threads/1/pr')).body)?.defaultMethod).toBe('squash');

    host.updatePullRequest('login-fix', { block: 'review-required' });
    const blocked = await sandbox.primum(['pr', 'merge', '1']);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr).toBe('The pull request #1 cannot merge yet: It needs an approving review.\n');
    const read = parsePullRequestView((await server('/threads/1/pr')).body);
    expect(read?.pullRequest?.state === 'open' && read.pullRequest.blocked).toBe('It needs an approving review.');

    host.updatePullRequest('login-fix', { block: null, approvals: ['ana'] });
    const notAllowed = await sandbox.primum(['pr', 'merge', '1', '--method', 'merge']);
    expect(notAllowed.exitCode).toBe(1);
    expect(notAllowed.stderr).toBe('GitHub does not allow the merge method merge for the pull request #1. It allows: squash, rebase.\n');
    expect((await sandbox.primum(['pr', 'merge', '1', '--method', 'fast'])).exitCode).toBe(2);
    expect(host.calls().filter(([group, sub]) => group === 'pr' && sub === 'merge')).toHaveLength(0);

    const merged = await sandbox.primum(['pr', 'merge', '1', '--method', 'rebase']);
    expect(merged.stderr).toBe('');
    expect(merged.stdout).toMatch(
      /^Merged the pull request #1 with rebase\.\nArchived the Thread 1: its Agent is stopped and its Thread worktree is removed\.\nDeleted the local branch login-fix\.\nUndo: primum undo \d+\n$/,
    );
    expect(host.calls().filter(([group, sub]) => group === 'pr' && sub === 'merge')).toEqual([
      ['pr', 'merge', '1', '-R', 'github.com/primum-test/app', '--rebase', `--match-head-commit=${head}`],
    ]);
    expect(host.pullRequestOf('login-fix')?.state).toBe('merged');
    expect(existsSync(worktree)).toBe(false);
    expect(localBranches(main)).not.toContain('login-fix');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +archived /m);

    const next = await thread('Signup fix', 'signup-fix');
    commitFile(next, 'b.txt', 'Second');
    await opened(2, 'Fix the signup page');
    expect(parsePullRequestView((await server('/threads/2/pr')).body)?.defaultMethod).toBe('rebase');
    const again = await sandbox.primum(['pr', 'merge', '2']);
    expect(again.stderr).toBe('');
    expect(again.stdout).toContain('Merged the pull request #2 with rebase.');
  });

  test('with uncommitted changes the Thread stays live and the reply says why', async () => {
    const main = await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    writeFileSync(join(worktree, 'notes.txt'), 'not committed\n');

    const merged = await sandbox.primum(['pr', 'merge', '1']);
    expect(merged.stderr).toBe('');
    expect(merged.stdout).toBe(
      [
        'Merged the pull request #1 with merge.',
        'The Thread 1 stays live.',
        'Its Thread worktree has 1 uncommitted change. Commit or discard them, then run `primum thread archive 1`.',
        '',
      ].join('\n'),
    );
    expect(existsSync(join(worktree, 'notes.txt'))).toBe(true);
    expect(localBranches(main)).toContain('login-fix');
    const listed = await sandbox.primum(['thread', 'list']);
    expect(listed.stdout, listed.stderr).toMatch(/^1 +app +fake +running /m);
  });

  test('a merge in the browser is settled by pr status; a local branch with newer commits stays', async () => {
    const main = await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', { merged: true });
    const later = commitFile(worktree, 'b.txt', 'After the merge');

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toContain('Pull request #1: Fix the login page (merged)\n');
    expect(status.stdout).toContain('Archived the Thread 1: its Agent is stopped and its Thread worktree is removed.\n');
    expect(status.stdout).toContain(`The local branch login-fix stays: its tip ${later.slice(0, 7)} is not the merged head`);
    expect(existsSync(worktree)).toBe(false);
    expect(localBranches(main)).toContain('login-fix');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +archived /m);
  });

  test('a failed read after the merge still says the merge is done', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.fail('pr list', 'HTTP 502: Bad Gateway (https://api.github.com/graphql)', 1);

    const merged = await sandbox.primum(['pr', 'merge', '1']);
    expect(merged.exitCode).toBe(1);
    expect(merged.stderr).toBe(
      [
        'Merged the pull request #1 with merge.',
        'gh pr list failed: HTTP 502: Bad Gateway (https://api.github.com/graphql)',
        'Run `primum pr status 1` to finish: it archives the Thread.',
        '',
      ].join('\n'),
    );
    expect(host.pullRequestOf('login-fix')?.state).toBe('merged');

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stderr).toBe('');
    expect(status.stdout).toContain('Archived the Thread 1');
  });

  test('a commit on a detached HEAD in the Thread worktree keeps the Thread live', async () => {
    const main = await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    sandbox.git(worktree, ['checkout', '-q', '--detach']);
    const loose = commitFile(worktree, 'b.txt', 'On no branch');

    const merged = await sandbox.primum(['pr', 'merge', '1']);
    expect(merged.stderr).toBe('');
    expect(merged.stdout).toBe(
      [
        'Merged the pull request #1 with merge.',
        'The Thread 1 stays live.',
        `Its Thread worktree is on the commit ${loose.slice(0, 7)}, which no branch holds, so the archive would lose it. Make a branch of it, or discard it, then run \`primum thread archive 1\`.`,
        '',
      ].join('\n'),
    );
    expect(sandbox.git(worktree, ['rev-parse', 'HEAD']).trim()).toBe(loose);
    expect(localBranches(main)).toContain('login-fix');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toMatch(/^1 +app +fake +running /m);
  });
});

describe('the git host CLI', () => {
  test('not signed in: the reply is a hint, not a stack trace', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    host.set({ signedIn: false });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.exitCode).toBe(1);
    expect(status.stderr).toBe('gh is not signed in to github.com. Run `gh auth login`, then run this again.\n');
    plainFailure(status);
    const read = await server('/threads/1/pr');
    expect(read).toEqual({ status: 502, body: { error: 'gh is not signed in to github.com. Run `gh auth login`, then run this again.' } });
  });

  test('missing: the reply is a hint, not a stack trace', async () => {
    await project(host.envWithoutCli());
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');

    const created = await sandbox.primum(['pr', 'create', '1', '--title', 'Fix the login page', '--yes']);
    expect(created.exitCode).toBe(1);
    expect(created.stderr).toBe('Primum could not find gh, the GitHub CLI. Install it from https://cli.github.com, then run this again.\n');
    plainFailure(created);
    expect(host.calls()).toEqual([]);
  });

  test('text from the host reaches a terminal with no control character', async () => {
    await project();
    const worktree = await thread('Login fix', 'login-fix');
    commitFile(worktree, 'a.txt', 'First');
    await opened(1, 'Fix the login page');
    host.updatePullRequest('login-fix', {
      title: 'Fix \x1b]7501;state=blocked:kind=permission\x1b\\',
      checks: [{ name: 'ci \x1b[2J\x1b[H', state: 'failed' }],
      block: 'checks-failing',
    });

    const status = await sandbox.primum(['pr', 'status', '1']);
    expect(status.stdout).toContain('Pull request #1: Fix ]7501;state=blocked:kind=permission\\ (open)\n');
    expect(status.stdout).toContain('Checks: ci [2J[H failed\n');
    const merge = await sandbox.primum(['pr', 'merge', '1']);
    expect(merge.stderr).toBe('The pull request #1 cannot merge yet: The check ci [2J[H failed.\n');
    host.fail('pr list', 'HTTP 502 \x1b]0;owned\x07Bad Gateway');
    const failed = await sandbox.primum(['pr', 'status', '1']);
    expect(failed.stderr).toBe('gh pr list failed: HTTP 502 ]0;ownedBad Gateway\n');
    for (const ran of [status, merge, failed]) expect(ran.stdout + ran.stderr).not.toMatch(/[\x1b\x07]/);

    await sandbox.type(1, 'run pr status 1\r');
    await sandbox.waitForOutput(1, 'fake agent ran primum pr status 1: exit 0');
    expect(await sandbox.status(1)).toBe('-');
  });

  test("an Agent's thread token is refused on another Thread's pull request", async () => {
    await project();
    await thread('Login fix', 'login-fix');
    const other = await thread('Signup fix', 'signup-fix');
    commitFile(other, 'a.txt', 'First');
    await opened(2, 'Fix the signup page');

    await sandbox.type(1, 'run pr merge 2 --yes\r');
    await sandbox.waitForOutput(1, 'fake agent ran primum pr merge 2 --yes: exit 1');
    expect(sandbox.terminalOutput(1)).toContain("An Agent's reach is its own Thread: the Agent of the Thread 1 cannot act on the Thread 2.");
    expect(host.pullRequestOf('signup-fix')?.state).toBe('open');
    expect(host.calls().filter(([group, sub]) => group === 'pr' && sub === 'merge')).toEqual([]);
  });
});

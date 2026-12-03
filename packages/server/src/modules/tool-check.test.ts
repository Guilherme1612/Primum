import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from '../../test/harness.ts';
import { installFor } from '../tool-check.ts';
import { parseToolCheck, type ToolCheck, type ToolRow } from '../tool-check-view.ts';
import { installFakeAzureDevOps } from './azure-devops/fake-host.ts';
import { azureDevOps } from './azure-devops/module.ts';
import { installFakeGitHost, type FakeGitHost } from './fake-git-host.ts';
import { github } from './github/module.ts';
import { installFakeOpenCode } from './opencode/fake-server.ts';
import { openCode } from './opencode/module.ts';

let sandbox: Sandbox;
let gh: FakeGitHost;

beforeEach(() => {
  sandbox = makeSandbox();
  gh = installFakeGitHost(sandbox);
  // The primum row reads this key, not the user's own PATH; it does not exist.
  sandbox.env['PRIMUM_TEST_USER_PATH_KEY'] = `HKCU\\Software\\Primum test ${Math.random().toString(36).slice(2)}`;
});

afterEach(async () => {
  await sandbox.cleanUp();
});

function runFile(): { port: number; token: string } {
  return JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
}

async function get(path: string): Promise<Response> {
  const { port, token } = runFile();
  return fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

async function tools(): Promise<ToolCheck> {
  const response = await get('/tools');
  expect(response.status).toBe(200);
  const check = parseToolCheck(await response.json());
  if (!check) throw new Error('GET /tools answered in a shape the window does not take.');
  return check;
}

function row(check: ToolCheck, id: string): ToolRow | undefined {
  return check.rows.find((one) => one.id === id);
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

describe('GET /tools', () => {
  test('lists git, primum, every Agent and the release host CLI in order; a CLI that is not on the PATH shows its install command', async () => {
    Object.assign(sandbox.env, gh.envWithoutCli());
    await sandbox.startServer();

    const check = await tools();
    expect(check.rows.map((one) => one.id)).toEqual(['git', 'primum', 'claude', 'codex', 'opencode', 'fake', 'fake-chat', github.cli]);
    expect(row(check, 'git')).toMatchObject({ state: 'ready', text: null, command: null, fix: null });
    expect(row(check, 'git')?.version).toMatch(/^\d+\.\d+/);
    expect(row(check, 'fake')).toMatchObject({ state: 'ready', text: null, command: null, fix: null });
    expect(row(check, github.cli)).toEqual({
      id: github.cli,
      name: `${github.displayName} CLI (${github.cli})`,
      version: null,
      state: 'missing',
      text: expect.stringContaining('Primum could not find gh'),
      command: installFor(github.install),
      fix: null,
    });
    // The sandbox PATH and the test key do not hold the primum folder.
    const windows = process.platform === 'win32';
    expect(row(check, 'primum')).toMatchObject({
      state: 'off-path',
      text: expect.stringContaining('not on your PATH'),
      command: windows ? null : expect.stringMatching(/^export PATH="/),
      fix: windows ? 'path-add' : null,
    });
    expect(check.changes[0]).toMatch(/^The Primum folder, .+, holds its settings/);
    expect(check.changes).toContain(openCode.machineChange);
  });

  test('an OpenCode older than Primum runs is too old, with its update command, and the snapshot marks it for the New thread dialog', async () => {
    installFakeOpenCode(sandbox).setVersion('1.14.0\n');
    await sandbox.startServer();

    // The server reads every Agent's version when it starts.
    await until(async () => (await sandbox.snapshot()).agents.find((agent) => agent.id === 'opencode')?.tooOld !== null, 'the snapshot marks OpenCode too old');
    const agents = (await sandbox.snapshot()).agents;
    expect(agents.find((agent) => agent.id === 'opencode')?.tooOld).toContain('Primum runs OpenCode 2.4 or newer, and this one is 1.14.0.');
    expect(agents.find((agent) => agent.id === 'fake')?.tooOld).toBeNull();

    const check = await tools();
    expect(row(check, 'opencode')).toEqual({
      id: 'opencode',
      name: 'OpenCode',
      version: '1.14.0',
      state: 'too-old',
      text: expect.stringContaining('this one is 1.14.0'),
      command: 'npm install -g @opencode/cli',
      fix: null,
    });
    expect(row(check, github.cli)).toMatchObject({ state: 'ready', text: expect.stringContaining('can read Guilherme1612/primum') });
  });

  test('the release host CLI is signed out when its account cannot read the release repo', async () => {
    await sandbox.startServer();
    gh.fail('repo view', 'GraphQL: Could not resolve to a Repository with the name Guilherme1612/primum.');

    expect(row(await tools(), github.cli)).toMatchObject({ state: 'signed-out', text: expect.stringContaining('cannot read Guilherme1612/primum'), fix: 'sign-in' });
    expect(gh.calls()).toContainEqual(['repo', 'view', 'Guilherme1612/primum', '--json=name']);
  });

  test('a gh that cannot reach github.com shows the cause gh gives, not a missing access or sign-in', async () => {
    await sandbox.startServer();
    gh.fail('repo view', 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com');

    const text = row(await tools(), github.cli)?.text;
    expect(text).toBe('gh could not check github.com: error connecting to api.github.com check your internet connection or https://githubstatus.com');
  });

  test('the second host CLI shows only once a Project is on its host, and its missing extension gives the command that adds it', async () => {
    const az = installFakeAzureDevOps(sandbox);
    await sandbox.startServer();
    expect(row(await tools(), azureDevOps.cli)).toBeUndefined();

    const clone = sandbox.clone('app');
    az.useRemote(clone);
    expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
    const shown = await tools();
    expect(shown.rows.map((one) => one.id).slice(-2)).toEqual([github.cli, azureDevOps.cli]);
    expect(row(shown, azureDevOps.cli)).toMatchObject({ version: '2.92.0', state: 'ready', text: expect.stringContaining('Primum can read') });

    az.set({ extension: false });
    expect(row(await tools(), azureDevOps.cli)).toMatchObject({
      state: 'missing',
      text: expect.stringContaining('no azure-devops extension'),
      command: 'az extension add --name azure-devops',
    });
  });

  test('a sign-in terminal route answers 404 for a tool that is no git host CLI', async () => {
    await sandbox.startServer();
    expect((await get('/tools/nope/sign-in')).status).toBe(404);
  });
});

describe("gh's sign-in check", () => {
  const failed = (stderr: string) => github.check({ run: async () => ({ kind: 'failed', exit: 1, stderr }), repo: 'primum-test/repo' });

  test('names a sign-in only when gh asks for one; a gh past its time limit gives that cause', async () => {
    expect(await failed('You are not logged into any GitHub hosts. To log in, run: gh auth login')).toEqual({
      state: 'signed-out',
      hint: 'gh is not signed in to github.com. Run `gh auth login`, then run this again.',
    });
    expect(await failed('gh did not finish in 30 s.')).toEqual({ state: 'signed-out', hint: 'gh could not check github.com: gh did not finish in 30 s.' });
  });
});

describe('primum sign-in', () => {
  const savedOutput = () => {
    const file = join(sandbox.home, 'terminals', `sign-in-${github.cli}.log`);
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };

  test("opens the CLI's own sign-in in a terminal with prompts on; a second run starts it again with fresh output", async () => {
    gh.set({ signedIn: false });
    await sandbox.startServer();

    const opened = await sandbox.primum(['sign-in', github.cli]);
    expect(opened).toEqual({ stdout: expect.stringContaining(`Opened the sign-in of ${github.cli} in a terminal.`), stderr: '', exitCode: 0 });
    // The fake refuses to ask when GH_PROMPT_DISABLED is set, as the module's own env has it.
    await until(() => savedOutput().includes('fake gh: press Enter to sign in'), 'the fake sign-in asks');
    expect(savedOutput()).toContain('fake gh: auth login');
    expect(gh.calls()).toContainEqual(['auth', 'login']);

    expect((await sandbox.primum(['sign-in', github.cli])).exitCode).toBe(0);
    await until(() => gh.calls().filter((call) => call[0] === 'auth' && call[1] === 'login').length === 2, 'the second sign-in starts');
    await until(() => savedOutput().includes('press Enter'), 'the second sign-in asks');
    expect(savedOutput().match(/fake gh: auth login/g)).toHaveLength(1);
    expect(sandbox.logLines()).toContainEqual(expect.objectContaining({ command: 'sign-in', by: 'user-cli', result: 'ok' }));
  });

  test('is refused for an unknown tool and for an Agent', async () => {
    await sandbox.startServer();
    const unknown = await sandbox.primum(['sign-in', 'nope']);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain(`Primum knows no git host CLI named nope. It knows ${github.cli}, ${azureDevOps.cli}.`);

    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Sign in']);
    expect(started.exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent started session');
    await sandbox.type(1, `run sign-in ${github.cli}\r`);
    const output = await sandbox.waitForOutput(1, `fake agent ran primum sign-in ${github.cli}: exit 1`);
    expect(output).toContain("An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum sign-in`. Only the user can.");
    expect(gh.calls().some((call) => call[0] === 'auth' && call[1] === 'login')).toBe(false);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { windowsTool } from '../src/home.ts';
import { makeSandbox, stopProcess, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

const noProjects = 'No projects yet. Add one with: primum project add <path>\n';

describe('primum project add and project list', () => {
  test('adds a clone as a Project, from a path relative to the caller, and lists it', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('shop app');
    const mainCheckout = realpathSync.native(clone);

    const added = await sandbox.primum(['project', 'add', 'shop app'], sandbox.repos);
    expect(added).toEqual({
      stdout: `Added the Project shop app.\n  path: ${mainCheckout}\n  remote: origin\n  default branch: main\n  setup command: none found\n`,
      stderr: '',
      exitCode: 0,
    });

    const listed = await sandbox.primum(['project', 'list']);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.split('\n')).toEqual([
      'NAME      PINNED  ICON  DEFAULT BRANCH  PATH',
      `shop app  -       hex   main            ${mainCheckout}`,
      '',
    ]);
  });

  test('adds the top folder from a subfolder, refuses the same clone twice, and names a second clone of the same name -2', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('api');
    const other = sandbox.clone('api', join(sandbox.repos, 'elsewhere'));
    mkdirSync(join(clone, 'src'));

    expect((await sandbox.primum(['project', 'add', '.'], join(clone, 'src'))).exitCode).toBe(0);
    const again = await sandbox.primum(['project', 'add', clone]);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toBe(`${realpathSync.native(clone)} is already the Project api.\n`);
    const second = await sandbox.primum(['project', 'add', other]);
    expect(second.stdout).toContain('Added the Project api-2.');

    const listed = await sandbox.primum(['project', 'list']);
    expect(listed.stdout).toMatch(/^api  {2}/m);
    expect(listed.stdout).toMatch(/^api-2/m);
  });

  test('refuses a folder that is not a clone and stores nothing', async () => {
    await sandbox.startServer();
    const plain = join(sandbox.repos, 'plain folder');
    mkdirSync(plain);
    const noRemote = join(sandbox.repos, 'local only');
    sandbox.git(sandbox.repos, ['init', '--quiet', noRemote]);

    const refused = await sandbox.primum(['project', 'add', plain]);
    expect(refused).toEqual({
      stdout: '',
      stderr: `${plain} is not a git clone. Add a folder that you cloned from a repo.\n`,
      exitCode: 1,
    });
    const notAClone = await sandbox.primum(['project', 'add', noRemote]);
    expect(notAClone.exitCode).toBe(1);
    expect(notAClone.stderr).toContain('has no remote, so it is not a clone.');
    const missing = await sandbox.primum(['project', 'add', join(sandbox.repos, 'nothing here')]);
    expect(missing.exitCode).toBe(1);

    expect((await sandbox.primum(['project', 'list'])).stdout).toBe(noProjects);
  });

  test('shows the sign-in hint when git ls-remote cannot read the remote, and stores nothing', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('offline');
    sandbox.git(clone, ['remote', 'set-url', 'origin', join(sandbox.repos, 'missing.git')]);

    const failed = await sandbox.primum(['project', 'add', clone]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toBe('');
    const [first, gitLine, hint] = failed.stderr.split('\n');
    expect(first).toBe('Primum could not read the remote origin.');
    expect(gitLine).toMatch(/^git: fatal: /);
    expect(hint).toBe('Sign in to git the usual way, then run this again.');

    expect((await sandbox.primum(['project', 'list'])).stdout).toBe(noProjects);
  });

  test('never shows the password of a remote URL in the error', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('secret remote');
    sandbox.git(clone, ['remote', 'set-url', 'origin', 'https://someone:hunter2secret@127.0.0.1:9/x.git']);

    const failed = await sandbox.primum(['project', 'add', clone]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain('Primum could not read the remote origin.');
    expect(failed.stderr).not.toContain('hunter2secret');
  });

  test('a missing <path> is a usage error with exit code 2', async () => {
    await sandbox.startServer();
    const ran = await sandbox.primum(['project', 'add']);
    expect(ran).toEqual({
      stdout: '',
      stderr: 'Missing <path>, the folder of a clone.\nUsage: primum project add <path>\n',
      exitCode: 2,
    });
  });
});

describe('primum project rename, pin, move and icon', () => {
  async function threeProjects(): Promise<void> {
    await sandbox.startServer();
    for (const name of ['alpha', 'beta', 'gamma']) {
      expect((await sandbox.primum(['project', 'add', sandbox.clone(name)])).exitCode).toBe(0);
    }
  }

  test('rename gives a Project a new name, and refuses a name another Project has', async () => {
    await threeProjects();

    expect(await sandbox.primum(['project', 'rename', 'alpha', 'Shop App'])).toEqual({
      stdout: 'Renamed the Project alpha to Shop App.\n',
      stderr: '',
      exitCode: 0,
    });
    expect(await sandbox.primum(['project', 'rename', 'beta', 'Shop App'])).toEqual({
      stdout: '',
      stderr: 'There is already a Project named Shop App.\n',
      exitCode: 1,
    });
    const unknown = await sandbox.primum(['project', 'rename', 'alpha', 'other']);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toBe('There is no Project named alpha. Run `primum project list` to see the names.\n');
    expect((await sandbox.primum(['project', 'rename', 'beta', '   '])).exitCode).toBe(2);
    expect((await sandbox.primum(['project', 'rename', 'beta'])).exitCode).toBe(2);

    expect(await names()).toEqual(['Shop App', 'beta', 'gamma']);
  });

  test('pin puts a Project after the pinned ones, and --off puts it first after them', async () => {
    await threeProjects();

    expect((await sandbox.primum(['project', 'pin', 'gamma'])).stdout).toBe('Pinned the Project gamma.\n');
    expect(await names()).toEqual(['gamma', 'alpha', 'beta']);
    await sandbox.primum(['project', 'pin', 'beta']);
    expect(await names()).toEqual(['gamma', 'beta', 'alpha']);
    expect((await sandbox.primum(['project', 'pin', 'beta'])).stdout).toBe('The Project beta is already pinned.\n');

    expect((await sandbox.primum(['project', 'pin', 'gamma', '--off'])).stdout).toBe('Unpinned the Project gamma.\n');
    expect(await names()).toEqual(['beta', 'gamma', 'alpha']);
    const listed = await sandbox.primum(['project', 'list']);
    expect(listed.stdout).toMatch(/^beta +yes /m);
    expect(listed.stdout).toMatch(/^gamma +- /m);
    expect((await sandbox.primum(['project', 'pin', 'beta', '--soon'])).exitCode).toBe(2);
  });

  test('move puts a Project at a position of the bar, inside its own group', async () => {
    await threeProjects();

    expect((await sandbox.primum(['project', 'move', 'gamma', '1'])).stdout).toBe('Moved the Project gamma to position 1.\n');
    expect(await names()).toEqual(['gamma', 'alpha', 'beta']);
    await sandbox.primum(['project', 'move', 'gamma', '3']);
    expect(await names()).toEqual(['alpha', 'beta', 'gamma']);

    await sandbox.primum(['project', 'pin', 'beta']);
    expect(await sandbox.primum(['project', 'move', 'gamma', '1'])).toEqual({
      stdout: '',
      stderr: 'The Project gamma is not pinned, so its position can be 2 to 3.\n',
      exitCode: 1,
    });
    expect((await sandbox.primum(['project', 'move', 'beta', '2'])).stderr).toBe(
      'The Project beta is pinned, so its position can be 1 only.\n',
    );
    expect((await sandbox.primum(['project', 'move', 'gamma', 'first'])).exitCode).toBe(2);
    expect((await sandbox.primum(['project', 'move', 'gamma', '0'])).exitCode).toBe(2);
    expect(await names()).toEqual(['beta', 'alpha', 'gamma']);
  });

  test('icon sets one of the icons the window draws, and a new Project has hex', async () => {
    await threeProjects();

    expect((await sandbox.primum(['project', 'icon', 'beta', 'rocket'])).stdout).toBe('The Project beta has the icon rocket.\n');
    const wrong = await sandbox.primum(['project', 'icon', 'beta', 'unicorn']);
    expect(wrong.exitCode).toBe(2);
    expect(wrong.stderr).toContain('There is no icon unicorn. Pick one of: hex, cube, globe,');

    const listed = await sandbox.primum(['project', 'list']);
    expect(listed.stdout).toMatch(/^beta +- +rocket /m);
    expect(listed.stdout).toMatch(/^alpha +- +hex /m);
  });

  test('each of them leaves one log line', async () => {
    await threeProjects();
    await sandbox.primum(['project', 'rename', 'alpha', 'one']);
    await sandbox.primum(['project', 'pin', 'beta']);
    await sandbox.primum(['project', 'move', 'gamma', '2']);
    await sandbox.primum(['project', 'icon', 'gamma', 'moon']);

    const commands = sandbox.logLines().filter((line) => line['event'] === 'command').map((line) => line['command']);
    expect(commands.slice(3)).toEqual(['project rename', 'project pin', 'project move', 'project icon']);
  });

  async function names(): Promise<string[]> {
    const listed = await sandbox.primum(['project', 'list']);
    return listed.stdout.split('\n').slice(1, -1).map((row) => row.split(/ {2,}/)[0] ?? '');
  }
});

describe('the store', () => {
  test('a store written by slice 1 opens with its Projects unpinned and with the hex icon', async () => {
    const db = new DatabaseSync(join(sandbox.home, 'store.sqlite'));
    db.exec(`CREATE TABLE projects (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE, remote TEXT NOT NULL,
      default_branch TEXT, position INTEGER NOT NULL, created_at TEXT NOT NULL) STRICT;
      INSERT INTO projects VALUES (1, 'old', '/old', 'origin', 'main', 0, '2026-12-01T00:00:00.000Z');
      PRAGMA user_version = 1;`);
    db.close();

    await sandbox.startServer();
    const listed = await sandbox.primum(['project', 'list']);
    expect(listed.stdout).toMatch(/^old +- +hex +main /m);
  });
});

describe('the event stream', () => {
  test('sends the snapshot on connect and again after a Command changes something, whoever ran it', async () => {
    await sandbox.startServer();
    const stream = await openEvents(sandbox.home);
    try {
      expect(await stream.next()).toMatchObject({ projects: [], threads: [] });

      await sandbox.primum(['project', 'add', sandbox.clone('watched')]);
      const added = await stream.next();
      expect(added).toMatchObject({
        projects: [{
          id: 1,
          name: 'watched',
          path: realpathSync.native(join(sandbox.repos, 'watched')),
          pinned: false,
          icon: 'hex',
          defaultBranch: 'main',
          setupCommand: null,
          setupConfirmed: false,
        }],
        threads: [],
      });

      await sandbox.primum(['project', 'list']);
      await clickCli(sandbox.home, ['project', 'pin', 'watched']);
      expect(await stream.next()).toMatchObject({ projects: [{ name: 'watched', pinned: true }] });
    } finally {
      stream.close();
    }
  });

  test('refuses a client with no token', async () => {
    await sandbox.startServer();
    const { port } = runFile(sandbox.home);
    const response = await fetch(`http://127.0.0.1:${port}/events`);
    expect(response.status).toBe(401);
  });
});

describe('a click', () => {
  test('is logged with by: click, and any other by is refused', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('clicked');

    const reply = await clickCli(sandbox.home, ['project', 'add', clone]);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ exitCode: 0 });
    const robot = await postCli(sandbox.home, { argv: ['project', 'list'], cwd: sandbox.repos, by: 'robot' });
    expect(robot.status).toBe(400);

    const commands = sandbox.logLines().filter((line) => line['event'] === 'command');
    expect(commands.map(({ command, by }) => ({ command, by }))).toEqual([{ command: 'project add', by: 'click' }]);
  });
});

function runFile(home: string): { port: number; token: string } {
  return JSON.parse(readFileSync(join(home, 'run.json'), 'utf8'));
}

function postCli(home: string, body: unknown): Promise<Response> {
  const { port, token } = runFile(home);
  return fetch(`http://127.0.0.1:${port}/cli`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function clickCli(home: string, argv: string[]): Promise<Response> {
  return postCli(home, { argv, cwd: home, by: 'click' });
}

async function openEvents(home: string): Promise<{ next(): Promise<unknown>; close(): void }> {
  const { port, token } = runFile(home);
  const abort = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal,
  });
  expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (data) return JSON.parse(data.slice('data: '.length));
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('The event stream ended.');
        buffer += value;
      }
    },
    close: () => abort.abort(),
  };
}

describe('the server and the run file', () => {
  test('after the server is killed, a call made before the new server starts still works and sees the Project', async () => {
    const first = await sandbox.startServer();
    const clone = sandbox.clone('survivor');
    expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);

    await stopProcess(first);
    const pending = sandbox.primum(['project', 'list']);
    await sandbox.startServer();
    const listed = await pending;

    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain(realpathSync.native(clone));
  });

  test('a second server on the same home refuses to start', async () => {
    await sandbox.startServer();
    await expect(sandbox.startServer()).rejects.toThrow(/exited with 1: Primum is already running/);
  });

  // A home that passes no rights down, as on a CI runner: a new file there gets the
  // rights of the process that makes it (SYSTEM, Administrators and the user) as its own.
  test.each(['passes rights down', 'passes no rights down'])('the run file and the logs folder are readable by the user only, in a home that %s', async (home) => {
    if (home === 'passes no rights down' && process.platform === 'win32') {
      execFileSync(windowsTool('icacls.exe'), [sandbox.home, '/inheritance:r', '/grant:r', `*${userSid()}:F`], { windowsHide: true, stdio: 'ignore' });
    }
    await sandbox.startServer();
    const runFile = join(sandbox.home, 'run.json');
    const logs = join(sandbox.home, 'logs');
    expect(JSON.parse(readFileSync(runFile, 'utf8'))).toMatchObject({ version: 1, token: expect.stringMatching(/^[0-9a-f]{64}$/) });

    if (process.platform === 'win32') {
      const runFileEntries = aclEntries(sandbox.home, 'run.json');
      expect(runFileEntries).toHaveLength(1);
      expect(runFileEntries[0]).toMatch(/:\(F\)$/);
      const logEntries = aclEntries(sandbox.home, 'logs');
      expect(logEntries).toHaveLength(1);
      expect(logEntries[0]).toMatch(/:\(OI\)\(CI\)\(F\)$/);
    } else {
      expect(statSync(runFile).mode & 0o777).toBe(0o600);
      expect(statSync(logs).mode & 0o777).toBe(0o700);
    }
  });
});

describe('primum help', () => {
  test('prints every v1 command and read', async () => {
    await sandbox.startServer();
    const help = await sandbox.primum(['help']);
    expect(help.exitCode).toBe(0);

    const v1 = [
      'project add', 'project remove', 'project rename', 'project pin', 'project move', 'project icon', 'project set',
      'thread new', 'thread rename', 'thread pin', 'thread send', 'thread answer', 'thread stop', 'thread resume', 'thread archive',
      'stop --all', 'shell open', 'branch create', 'branch rename', 'branch delete',
      'commit', 'push', 'rebase', 'merge-base', 'revert', 'discard', 'undo',
      'pr create', 'pr status', 'pr merge', 'settings set',
      'project list', 'thread list', 'diagnostics save', 'diagnostics summary', 'update install', 'sign-in', 'path add', 'help',
    ];
    const listed = help.stdout
      .split('\n')
      .map((line) => /^ {2}primum (\S+(?: \S+)?) {2}/.exec(line)?.[1])
      .filter((name) => name !== undefined);
    expect(listed.sort()).toEqual([...v1].sort());
  });

  test('an unknown command is a usage error that lists the near commands', async () => {
    await sandbox.startServer();
    const ran = await sandbox.primum(['project', 'frobnicate']);
    expect(ran.exitCode).toBe(2);
    expect(ran.stderr).toContain('Unknown command: primum project frobnicate');
    expect(ran.stderr).toContain('primum project add <path>');
  });
});

describe('the log', () => {
  test('every Command leaves one line with by, result and ms, reads leave none, and no argument value or token is logged', async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('logged');
    const plain = join(sandbox.repos, 'plain');
    mkdirSync(plain);

    await sandbox.primum(['project', 'add', clone]);
    await sandbox.primum(['project', 'add', plain]);
    await sandbox.primum(['project', 'add']);
    await sandbox.primum(['thread', 'rename']);
    await sandbox.primum(['project', 'list']);
    await sandbox.primum(['help']);

    const lines = sandbox.logLines();
    const commands = lines.filter((line) => line['event'] === 'command');
    expect(commands.map(({ command, by, result }) => ({ command, by, result }))).toEqual([
      { command: 'project add', by: 'user-cli', result: 'ok' },
      { command: 'project add', by: 'user-cli', result: 'refused' },
      { command: 'project add', by: 'user-cli', result: 'usage' },
      { command: 'thread rename', by: 'user-cli', result: 'usage' },
    ]);
    for (const line of commands) expect(line['ms']).toEqual(expect.any(Number));
    expect(lines).toContainEqual(expect.objectContaining({ event: 'git', sub: 'ls-remote', exit: 0 }));
    expect(lines.map((line) => line['event'])).toContain('server-start');

    const raw = JSON.stringify(lines);
    const token = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')).token;
    expect(raw).not.toContain(token);
    expect(raw).not.toContain('logged');
    expect(raw).not.toContain('plain');
  });
});

function userSid(): string {
  const csv = execFileSync(windowsTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  return csv.trim().split(',').at(-1)!.replaceAll('"', '');
}

function aclEntries(folder: string, name: string): string[] {
  const output = execFileSync(windowsTool('icacls.exe'), [name], { cwd: folder, encoding: 'latin1', windowsHide: true });
  return output
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && !line.startsWith('Successfully'))
    .map((line, index) => (index === 0 ? line.slice(name.length) : line).trim());
}

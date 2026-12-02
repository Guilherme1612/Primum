import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { logDay, scrub } from '../src/log.ts';
import { gitHostModules } from '../src/modules/index.ts';
import { makeSandbox, type Sandbox } from './harness.ts';
import { readZip } from './zip-read.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

const dayMs = 86_400_000;
const logs = () => join(sandbox.home, 'logs');
const dayAgo = (days: number) => logDay(Date.now() - days * dayMs);
const tokenOf = (file: string) => (JSON.parse(readFileSync(join(sandbox.home, file), 'utf8')) as { token: string }).token;

// Every log file, of every process.
function allLogs(): string {
  return readdirSync(logs())
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => readFileSync(join(logs(), name), 'utf8'))
    .join('');
}

function eventsIn(prefix: string): Record<string, unknown>[] {
  return readdirSync(logs())
    .filter((name) => name.startsWith(prefix))
    .flatMap((name) => readFileSync(join(logs(), name), 'utf8').split('\n'))
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Waited in vain for ${what}.`);
    await sleep(100);
  }
}

async function project(): Promise<void> {
  const clone = sandbox.clone('app');
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
}

describe('the log', () => {
  test('a session leaves names and numbers, never the prompt, the terminal output, file content, a commit message or a token', async () => {
    await sandbox.startServer({ PRIMUM_TEST_SAMPLE_MS: '200' });
    await project();
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake-chat', '--title', 'Quiet logs'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'tick 1');
    const prompt = 'paint the fence purple 4417';
    expect((await sandbox.primum(['thread', 'send', '1', prompt])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, `fake agent answered "${prompt}"`);
    await sandbox.waitForStatus(1, 'finished');
    const worktree = join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'quiet-logs');
    writeFileSync(join(worktree, 'fence.txt'), 'file content 5530\n');
    const message = 'Commit subject kept out 9921';
    expect((await sandbox.primum(['commit', '1', '--message', message])).exitCode).toBe(0);
    // Memory and CPU from both processes, on the test clock.
    await until(() => eventsIn('server-').some((entry) => entry['event'] === 'resources'), 'the server resources');
    await until(() => eventsIn('terminal-host-').some((entry) => entry['event'] === 'resources'), 'the terminal host resources');

    const text = allLogs();
    for (const content of [prompt, 'fake agent', 'tick 1', 'file content 5530', message, tokenOf('run.json'), tokenOf('terminal-host.json')]) {
      expect(text).not.toContain(content);
    }
    const server = eventsIn('server-');
    expect(server).toContainEqual(expect.objectContaining({ event: 'command', command: 'thread send', by: 'user-cli', result: 'ok', ms: expect.any(Number) }));
    expect(server).toContainEqual(expect.objectContaining({ event: 'command', command: 'commit', result: 'ok' }));
    expect(server).toContainEqual(expect.objectContaining({ event: 'status', thread: 1, status: 'finished' }));
    expect(server).toContainEqual(expect.objectContaining({ event: 'hook', result: 'ok', held: false, ms: expect.any(Number) }));
    expect(server).toContainEqual(expect.objectContaining({ event: 'git', sub: 'commit', exit: 0 }));
    expect(server).toContainEqual(expect.objectContaining({ event: 'resources', memoryMb: expect.any(Number), cpuPercent: expect.any(Number) }));
  });

  test("git's error text loses a URL password, also without the scheme, and token-shaped text", async () => {
    await sandbox.startServer();
    const clone = sandbox.clone('secret remote');
    sandbox.git(clone, ['remote', 'set-url', 'origin', 'file://someone:hunter2secret@localhost/nonexistent/x.git']);
    const failed = await sandbox.primum(['project', 'add', clone]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).not.toContain('hunter2secret');

    const errors = eventsIn('server-').flatMap((entry) => (entry['event'] === 'git' && typeof entry['error'] === 'string' ? [entry['error']] : []));
    expect(errors.join('\n')).toContain('//localhost/nonexistent/x.git');
    expect(allLogs()).not.toContain('hunter2secret');

    const token = `ghp_${'a1B2'.repeat(9)}`;
    expect(scrub(`fatal: https://me:pw@example.invalid/x.git and ${token}`)).toBe('fatal: https://example.invalid/x.git and [token]');
  });

  test('the scrub masks a named secret with / + or =, the whole password of a URL and a bare base64 key, and keeps a commit hash and a path', () => {
    expect(scrub('remote: error: hook said AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toBe(
      'remote: error: hook said AWS_SECRET_ACCESS_KEY=[token]',
    );
    expect(scrub('remote: Authorization: Bearer dG9rZW4/dGV4dA==')).toBe('remote: Authorization: [token]');
    expect(scrub('fatal: https://user:p@ss@git.example.invalid/org')).toBe('fatal: https://git.example.invalid/org');
    expect(scrub(`fatal: key ${'aB3+'.repeat(10)}== was refused`)).toBe('fatal: key [token]== was refused');
    const sha = 'fatal: bad object 3f786850e387550fdab836ed7e6dc881de23001b';
    expect(scrub(sha)).toBe(sha);
    const frame = 'at run (file:///C:/Users/me/Desktop/Repo/Factory/packages/server/src/terminal-host/sessions/status.ts:12:5)';
    expect(scrub(frame)).toBe(frame);
  });

  test('logLevel debug adds the HTTP requests, and info leaves them out', async () => {
    await sandbox.startServer();
    const http = () => eventsIn('server-').filter((entry) => entry['event'] === 'http');
    await sandbox.primum(['project', 'list']);
    expect(http()).toEqual([]);

    expect((await sandbox.primum(['settings', 'set', 'logLevel', 'debug'])).exitCode).toBe(0);
    await sandbox.primum(['project', 'list']);
    expect(http()).toContainEqual(expect.objectContaining({ method: 'POST', path: '/cli', status: 200, ms: expect.any(Number) }));

    expect((await sandbox.primum(['settings', 'set', 'logLevel', 'info'])).exitCode).toBe(0);
    const before = http().length;
    await sandbox.primum(['project', 'list']);
    expect(http()).toHaveLength(before);
    expect((await sandbox.primum(['settings', 'set', 'logLevel', 'loud'])).stderr).toContain('logLevel is info or debug.');
  });

  test('the server deletes log files past 14 days, then the oldest past 200 MB, and keeps the 5 newest crash dumps', async () => {
    const reports = join(logs(), 'crashes', 'reports');
    mkdirSync(reports, { recursive: true });
    const file = (name: string) => join(logs(), name);
    for (const name of [`server-${dayAgo(20)}.jsonl`, `window-${dayAgo(14)}.jsonl`, `terminal-host-${dayAgo(13)}.jsonl`, 'notes.txt']) writeFileSync(file(name), '{}\n');
    for (let hour = 0; hour < 7; hour += 1) {
      const dump = join(reports, `dump-${hour}.dmp`);
      writeFileSync(dump, 'dump');
      const at = new Date(Date.now() - hour * 3_600_000);
      utimesSync(dump, at, at);
    }

    await sandbox.startServer({ PRIMUM_TEST_SAMPLE_MS: '200' });
    expect(existsSync(file(`server-${dayAgo(20)}.jsonl`))).toBe(false);
    expect(existsSync(file(`window-${dayAgo(14)}.jsonl`))).toBe(false);
    expect(existsSync(file(`terminal-host-${dayAgo(13)}.jsonl`))).toBe(true);
    expect(existsSync(file('notes.txt'))).toBe(true);
    expect(readdirSync(reports).sort()).toEqual(['dump-0.dmp', 'dump-1.dmp', 'dump-2.dmp', 'dump-3.dmp', 'dump-4.dmp']);

    // 240 MB in two files: the oldest go until the rest fit, and today's file stays.
    for (const days of [5, 3]) {
      writeFileSync(file(`server-${dayAgo(days)}.jsonl`), '');
      truncateSync(file(`server-${dayAgo(days)}.jsonl`), 120 * 1024 * 1024);
    }
    await until(() => !existsSync(file(`server-${dayAgo(5)}.jsonl`)), 'the prune past 200 MB');
    expect(existsSync(file(`terminal-host-${dayAgo(13)}.jsonl`))).toBe(false);
    expect(existsSync(file(`server-${dayAgo(3)}.jsonl`))).toBe(true);
    expect(existsSync(file(`server-${dayAgo(0)}.jsonl`))).toBe(true);
  });
});

describe('primum diagnostics save', () => {
  test('writes a zip to Downloads with 3 days of logs, the versions and settings.json, and crash dumps only when asked', async () => {
    await sandbox.startServer();
    await project();
    expect((await sandbox.primum(['settings', 'set', 'promptBox', 'line'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Bundle'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'tick 1');
    writeFileSync(join(logs(), `window-${dayAgo(2)}.jsonl`), '{"t":1,"event":"window-stop","pid":1}\n');
    writeFileSync(join(logs(), `server-${dayAgo(3)}.jsonl`), '{"t":1,"event":"server-stop","pid":1}\n');
    mkdirSync(join(logs(), 'crashes', 'reports'), { recursive: true });
    writeFileSync(join(logs(), 'crashes', 'reports', 'one.dmp'), 'dump bytes');

    const saved = await sandbox.primum(['diagnostics', 'save']);
    expect(saved.stderr).toBe('');
    expect(saved.exitCode).toBe(0);
    const path = /^Saved the Diagnostics bundle: (.+\.zip)$/m.exec(saved.stdout)?.[1] ?? '';
    expect(dirname(path)).toBe(join(sandbox.repos, 'Downloads'));
    expect(saved.stdout).toContain('Primum sends nothing');
    const bundle = readZip(readFileSync(path));
    expect([...bundle.keys()].sort()).toEqual(
      [`logs/server-${dayAgo(0)}.jsonl`, `logs/terminal-host-${dayAgo(0)}.jsonl`, `logs/window-${dayAgo(2)}.jsonl`, 'settings.json', 'versions.json'].sort(),
    );
    expect(bundle.get('settings.json')?.toString('utf8')).toBe(readFileSync(join(sandbox.home, 'settings.json'), 'utf8'));
    const everything = Buffer.concat([...bundle.values()]).toString('utf8');
    for (const content of [tokenOf('run.json'), tokenOf('terminal-host.json'), 'fake agent', 'tick 1', 'dump bytes']) expect(everything).not.toContain(content);
    const versions = JSON.parse(bundle.get('versions.json')?.toString('utf8') ?? '{}') as Record<string, unknown>;
    expect(versions).toMatchObject({ primum: '0.1.0', primumProgram: 'primum 0.1.0', node: process.versions.node, git: expect.stringMatching(/^git version /) });
    expect(versions['os']).toEqual(expect.any(String));
    expect(Object.keys(versions['agents'] as object)).toEqual(expect.arrayContaining(['fake', 'fake-chat']));
    expect(Object.keys(versions['gitHosts'] as object)).toEqual(gitHostModules().map((module) => module.id));

    const withDumps = await sandbox.primum(['diagnostics', 'save', '--crash-dumps']);
    expect(withDumps.exitCode).toBe(0);
    expect(withDumps.stdout).toContain('and 1 crash dump.');
    const second = /^Saved the Diagnostics bundle: (.+\.zip)$/m.exec(withDumps.stdout)?.[1] ?? '';
    expect(second).not.toBe(path);
    const dumped = readZip(readFileSync(second));
    expect(dumped.get('crashes/reports/one.dmp')?.toString('utf8')).toBe('dump bytes');
    expect([...dumped.keys()].filter((name) => !name.startsWith('crashes/')).sort()).toEqual([...bundle.keys()].sort());

    expect((await sandbox.primum(['diagnostics', 'save', '--everything'])).exitCode).toBe(2);
    // A read, not a Command: no command line in the log.
    expect(eventsIn('server-').filter((entry) => String(entry['command']).startsWith('diagnostics'))).toEqual([]);
  });

  test('from the window goes to the Downloads folder it names, and answers the path as data', async () => {
    await sandbox.startServer({ PRIMUM_TEST_DOWNLOADS: '' });
    const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
    const post = async (body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/diagnostics`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const moved = join(sandbox.repos, 'D drive', 'Downloads');
    const saved = await post({ crashDumps: false, folder: moved });
    expect(saved.status).toBe(200);
    const path = String(saved.body['path']);
    expect(dirname(path)).toBe(moved);
    expect([...readZip(readFileSync(path)).keys()]).toContain('versions.json');

    expect((await post({ crashDumps: false, folder: 'Downloads' })).status).toBe(400);
  });
});

describe('primum diagnostics summary', () => {
  test('prints p50 and p95 of the last 7 days beside each speed target, marks a miss, and counts the failures', async () => {
    const now = Date.now();
    const line = (t: number, entry: object) => `${JSON.stringify({ t, ...entry })}\n`;
    mkdirSync(logs(), { recursive: true });
    const window = [500, 800, 1200, 1500, 2400].map((ms) => line(now - 1000, { event: 'window-start', pid: 1, ms, joined: true }));
    window.push(line(now - 1000, { event: 'window-start', pid: 1, ms: 9000, joined: false }));
    window.push(line(now - 1000, { event: 'process-gone', process: 'page', reason: 'crashed', exitCode: 2 }));
    writeFileSync(join(logs(), `window-${logDay(now - 1000)}.jsonl`), window.join(''));
    const threeDays = now - 3 * dayMs;
    writeFileSync(
      join(logs(), `server-${logDay(threeDays)}.jsonl`),
      [
        ...[3000, 4000].map((ms) => line(threeDays, { event: 'command', command: 'thread new', by: 'click', result: 'ok', ms })),
        line(threeDays, { event: 'command', command: 'thread new', by: 'click', result: 'refused', ms: 9000 }),
        ...Array.from({ length: 20 }, (_, index) => line(threeDays, { event: 'hook', agent: 'fake', hook: 'Stop', thread: 1, result: 'ok', ms: index + 1, held: false })),
        line(threeDays, { event: 'hook', agent: 'fake', hook: 'PreToolUse', thread: 1, result: 'ok', ms: 600_000, held: true }),
        ...[10, 20, 30, 400].map((ms) => line(threeDays, { event: 'git', sub: 'status', exit: 0, ms })),
        line(threeDays, { event: 'wait-open', thread: 1, card: 1, kind: 'error', subagent: false }),
        line(threeDays, { event: 'wait-open', thread: 1, card: 2, kind: 'error', subagent: false }),
        line(threeDays, { event: 'wait-open', thread: 1, card: 3, kind: 'approval', subagent: false }),
        line(threeDays, { event: 'uncaught', name: 'TypeError', stack: 'at x' }),
        ...[1, 2, 3].map(() => line(threeDays, { event: 'reader-drift', thread: 1, kind: 'record' })),
        line(threeDays, { event: 'update', step: 'rolled-back' }),
        line(threeDays, { event: 'update', step: 'found' }),
        'not json\n',
      ].join(''),
    );
    const nineDays = now - 9 * dayMs;
    writeFileSync(join(logs(), `server-${logDay(nineDays)}.jsonl`), line(nineDays, { event: 'command', command: 'thread new', by: 'click', result: 'ok', ms: 60_000 }));

    await sandbox.startServer();
    const summary = await sandbox.primum(['diagnostics', 'summary']);
    expect(summary.stderr).toBe('');
    expect(summary.exitCode).toBe(0);
    expect(summary.stdout).toContain(`The last 7 days, from ${logDay(now - 7 * dayMs)} to`);
    expect(summary.stdout).toMatch(/^ +calls +p50 +p95 +target$/m);
    expect(summary.stdout).toMatch(/^Start-up +5 +1\.2 s +2\.4 s +under 2 s +misses$/m);
    expect(summary.stdout).toMatch(/^Thread start +2 +3 s +4 s +under 5 s$/m);
    expect(summary.stdout).toMatch(/^Hook round trip +20 +10 ms +19 ms +under 50 ms$/m);
    expect(summary.stdout).toMatch(/^Git calls +4 +20 ms +400 ms$/m);
    expect(summary.stdout).toMatch(/^Stop on error +2$/m);
    expect(summary.stdout).toMatch(/^Crashes +2$/m);
    expect(summary.stdout).toMatch(/^Reader fallbacks +3$/m);
    expect(summary.stdout).toMatch(/^Update rollbacks +1$/m);
  });
});

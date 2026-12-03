import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeSandbox, type Sandbox } from '../../../test/harness.ts';
import { prependPath } from '../fake-git-host.ts';
import { installFakeOpenCode, startFakeSharedServer, type FakeSharedServer } from './fake-server.ts';

let sandbox: Sandbox;
let fake: ReturnType<typeof installFakeOpenCode>;
let shared: FakeSharedServer | undefined;

beforeEach(() => {
  sandbox = makeSandbox();
  fake = installFakeOpenCode(sandbox);
});

afterEach(async () => {
  await shared?.close();
  shared = undefined;
  await sandbox.cleanUp();
});

const note = () => join(sandbox.home, 'opencode-note.md');
const configFile = (name = 'opencode.jsonc') => join(fake.configFolder, name);

async function project(): Promise<void> {
  await sandbox.startServer();
  expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
}

const newThread = (title: string) => sandbox.primum(['thread', 'new', 'app', '--agent', 'opencode', '--title', title]);

function worktreeOf(stdout: string): string {
  const worktree = /^ {2}worktree: (.+)$/m.exec(stdout)?.[1];
  if (!worktree) throw new Error(`No worktree in:\n${stdout}`);
  return worktree;
}

describe('the OpenCode config line', () => {
  const original = [
    '// my OpenCode config',
    '{',
    '  "$schema": "https://opencode.ai/config.json",',
    '  /* the look */ "theme": "dark",',
    '}',
    '',
  ].join('\n');

  test('is added once, keeps the comments, and is not added again after the user takes it out', async () => {
    mkdirSync(fake.configFolder, { recursive: true });
    writeFileSync(configFile(), original);
    await project();

    const first = await newThread('First');
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain(`Primum added one line to your OpenCode config, ${configFile()}: an instructions entry for ${note()}`);
    expect(readFileSync(configFile(), 'utf8')).toBe(
      original.replace('"theme": "dark",', `"theme": "dark",\n  "instructions": [${JSON.stringify(note())}],`),
    );
    expect(readFileSync(note(), 'utf8')).toContain('help');
    expect(sandbox.logLines().filter((line) => line['event'] === 'agent-config')).toEqual([
      expect.objectContaining({ agent: 'opencode', result: 'changed' }),
    ]);
    await sandbox.waitForOutput(1, 'fake opencode []');

    writeFileSync(configFile(), original);
    const second = await newThread('Second');
    expect(second.exitCode).toBe(0);
    expect(second.stdout).not.toContain('OpenCode config');
    expect(readFileSync(configFile(), 'utf8')).toBe(original);
    expect(readdirSync(fake.configFolder)).toEqual(['opencode.jsonc']);
  });

  test('makes the config file when there is none', async () => {
    await project();
    expect((await newThread('First')).exitCode).toBe(0);
    expect(readFileSync(configFile(), 'utf8')).toBe(`{\n  "instructions": [${JSON.stringify(note())}]\n}\n`);
  });

  test('writes nothing to a file it cannot parse, and shows a hint each time', async () => {
    const broken = '{\n  "theme": "dark"\n  "model": "x"\n}\n';
    mkdirSync(fake.configFolder, { recursive: true });
    writeFileSync(configFile('opencode.json'), broken);
    await project();

    for (const title of ['First', 'Second']) {
      const started = await newThread(title);
      expect(started.exitCode).toBe(0);
      expect(started.stdout).toContain(`Primum could not add its note to your OpenCode config, ${configFile('opencode.json')}, and changed nothing: line 2: a comma or } is missing`);
    }
    expect(readFileSync(configFile('opencode.json'), 'utf8')).toBe(broken);
    expect(readdirSync(fake.configFolder)).toEqual(['opencode.json']);
    expect(sandbox.logLines().filter((line) => line['event'] === 'agent-config').map((line) => line['result'])).toEqual(['hint', 'hint']);
  });

  test('a note Primum cannot write gives a hint, and the Thread starts', async () => {
    mkdirSync(note());
    await project();
    const started = await newThread('First');
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain(`Primum could not add its note to your OpenCode config, ${configFile()}, and changed nothing:`);
    await sandbox.waitForOutput(1, 'fake opencode []');
    expect(existsSync(configFile())).toBe(false);
  });

  test('a resume writes the note again', async () => {
    await project();
    expect((await newThread('First')).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake opencode []');
    writeFileSync(note(), 'an old note');
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect(await sandbox.primum(['thread', 'resume', '1'])).toEqual({ stdout: 'Resumed the Thread 1 with OpenCode.\n', stderr: '', exitCode: 0 });
    expect(readFileSync(note(), 'utf8')).toContain('help');
  });

  test('goes into the file a linked config points at, and the link stays', async (context) => {
    const linked = join(sandbox.repos, 'dotfiles', 'opencode.jsonc');
    mkdirSync(dirname(linked), { recursive: true });
    writeFileSync(linked, '{}\n');
    mkdirSync(fake.configFolder, { recursive: true });
    try {
      symlinkSync(linked, configFile(), 'file');
    } catch {
      context.skip('this machine does not let the test make a symlink');
    }
    await project();
    expect((await newThread('First')).exitCode).toBe(0);
    expect(lstatSync(configFile()).isSymbolicLink()).toBe(true);
    expect(readFileSync(linked, 'utf8')).toBe(`{\n  "instructions": [${JSON.stringify(note())}]\n}\n`);
  });
});

describe('the OpenCode version', () => {
  test('primum thread new refuses OpenCode below 2.4 and starts 2.10, and the New thread dialog offers it again', async () => {
    const tooOld = async () => (await sandbox.snapshot()).agents.find((agent) => agent.id === 'opencode')?.tooOld;
    fake.setVersion('2.3.9\n');
    await project();
    const refused = await newThread('Old');
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toBe('Primum runs OpenCode 2.4 or newer, and this one is 2.3.9. Update it with `npm install -g @opencode/cli`, then run this again.\n');
    expect((await sandbox.primum(['thread', 'list'])).stdout).toContain('No Threads yet.');
    expect(existsSync(configFile())).toBe(false);
    expect(await tooOld()).toContain('this one is 2.3.9');

    fake.setVersion('opencode 2.10.1\n');
    expect((await newThread('New')).exitCode).toBe(0);
    expect(await tooOld()).toBeNull();
  });

  test('reads the version in the environment of the Agent terminal', async () => {
    const shim = join(sandbox.repos, 'env shim');
    mkdirSync(shim, { recursive: true });
    if (process.platform === 'win32') {
      writeFileSync(join(shim, 'opencode.cmd'), '@if defined ELECTRON_RUN_AS_NODE (echo 2.3.0) else (echo 2.4.0)\r\n');
    } else {
      writeFileSync(join(shim, 'opencode'), '#!/bin/sh\nif [ -n "$ELECTRON_RUN_AS_NODE" ]; then echo 2.3.0; else echo 2.4.0; fi\n', { mode: 0o755 });
    }
    prependPath(sandbox, shim);
    // The window runs the server with Electron's binary as Node; an Agent never gets that.
    await sandbox.startServer({ ELECTRON_RUN_AS_NODE: '1' });
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    const started = await newThread('Shim');
    expect(started.stderr).toBe('');
    expect(started.exitCode).toBe(0);
  });

  test.runIf(process.platform === 'win32')('reads the version of an npm shim, a batch file', async () => {
    const shim = join(sandbox.repos, 'shim bin');
    mkdirSync(shim, { recursive: true });
    writeFileSync(join(shim, 'opencode.cmd'), '@echo 2.3.0\r\n');
    const pathKey = Object.keys(sandbox.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    sandbox.env[pathKey] = sandbox.env[pathKey]?.replace(fake.bin, shim);
    await project();
    const refused = await newThread('Shim');
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('this one is 2.3.0');
  });
});

describe('the OpenCode shared server', () => {
  async function watched(): Promise<{ worktree: string; server: FakeSharedServer }> {
    const server = await startFakeSharedServer(fake.stateFolder);
    shared = server;
    await project();
    const connected = server.connected();
    const started = await newThread('Watched');
    expect(started.exitCode).toBe(0);
    await connected;
    const worktree = worktreeOf(started.stdout);
    server.sessions.set('ses_main1', { id: 'ses_main1', directory: worktree });
    return { worktree, server };
  }

  test('marks the turn, holds an Approval request until it is answered, and answers through the API', async () => {
    const { worktree, server } = await watched();
    server.send('session.created', { info: { id: 'ses_main1', directory: worktree } });
    server.send('session.status', { sessionID: 'ses_main1', status: { type: 'busy' } });
    await sandbox.waitForStatus(1, 'working');

    server.send('permission.asked', { id: 'per_1', sessionID: 'ses_main1', permission: 'bash', patterns: ['npm test'] });
    await sandbox.waitForStatus(1, 'needs-me');
    expect(await sandbox.primum(['thread', 'answer', '1', 'allow'])).toEqual({ stdout: 'Allowed the Approval request of the Thread 1.\n', stderr: '', exitCode: 0 });
    expect(await server.waitForReply(1)).toEqual([
      { path: '/api/session/ses_main1/permission/per_1/reply', body: { reply: 'once' }, authorized: true },
    ]);
    await sandbox.waitForStatus(1, 'working');

    server.send('permission.asked', { id: 'per_2', sessionID: 'ses_main1', permission: 'edit', patterns: ['a.ts'] });
    await sandbox.waitForStatus(1, 'needs-me');
    server.send('permission.replied', { sessionID: 'ses_main1', requestID: 'per_2', reply: 'once' });
    await sandbox.waitForStatus(1, 'working');

    server.send('form.created', {
      id: 'frm_1',
      sessionID: 'ses_main1',
      questions: [{ header: 'Pick', question: 'Which one?', options: [{ label: 'Red' }, { label: 'Blue', description: 'the sea' }] }],
    });
    await sandbox.waitForStatus(1, 'needs-me');
    expect((await sandbox.primum(['thread', 'answer', '1', '2'])).stdout).toBe('Answered the Question of the Thread 1.\n');
    expect((await server.waitForReply(2))[1]).toEqual({ path: '/api/session/ses_main1/form/frm_1/reply', body: { answers: [['Blue']] }, authorized: true });

    server.send('session.status', { sessionID: 'ses_main1', status: { type: 'idle' } });
    await sandbox.waitForStatus(1, 'finished');

    server.send('session.error', { sessionID: 'ses_main1', error: { name: 'APIError', data: { message: 'rate limited' } } });
    await sandbox.waitForStatus(1, 'needs-me');
    expect(JSON.stringify(sandbox.logLines())).not.toContain(server.password);
  });

  test('a denial goes back with its message, and a session of another folder counts for no Thread', async () => {
    const { server } = await watched();
    server.sessions.set('ses_other', { id: 'ses_other', directory: sandbox.repos });
    server.send('permission.asked', { id: 'per_9', sessionID: 'ses_other', permission: 'bash', patterns: ['rm -rf'] });
    server.send('permission.asked', { id: 'per_3', sessionID: 'ses_main1', permission: 'bash', patterns: ['git push'] });
    await sandbox.waitForStatus(1, 'needs-me');
    expect((await sandbox.primum(['thread', 'answer', '1', 'deny', '--message', 'not yet'])).exitCode).toBe(0);
    expect(await server.waitForReply(1)).toEqual([
      { path: '/api/session/ses_main1/permission/per_3/reply', body: { reply: 'reject', message: 'not yet' }, authorized: true },
    ]);
  });

  test('an answer the server refuses brings its card back', async () => {
    const { server } = await watched();
    const asked = { id: 'per_1', sessionID: 'ses_main1', permission: 'bash', patterns: ['npm test'] };
    server.pending.permissions.push(asked);
    server.send('permission.asked', asked);
    await sandbox.waitForStatus(1, 'needs-me');
    server.refuse = 1;
    expect((await sandbox.primum(['thread', 'answer', '1', 'allow'])).exitCode).toBe(0);
    await sandbox.waitForStatus(1, 'needs-me');
    expect((await sandbox.primum(['thread', 'answer', '1', 'allow'])).exitCode).toBe(0);
    expect(await server.waitForReply(1)).toEqual([
      { path: '/api/session/ses_main1/permission/per_1/reply', body: { reply: 'once' }, authorized: true },
    ]);
  });

  test('a Thread resumed while another keeps the stream open gets the asks that wait for it', async () => {
    const { server } = await watched();
    expect((await newThread('Other')).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    server.pending.permissions.push({ id: 'per_4', sessionID: 'ses_main1', permission: 'bash', patterns: ['npm test'] });
    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    await sandbox.waitForStatus(1, 'needs-me');
  });

  test('a session opened by hand in the Thread worktree does not take the place of the first one', async () => {
    const { worktree, server } = await watched();
    server.send('session.status', { sessionID: 'ses_main1', status: { type: 'busy' } });
    await sandbox.waitForStatus(1, 'working');
    server.send('session.status', { sessionID: 'ses_main1', status: { type: 'idle' } });
    await sandbox.waitForStatus(1, 'finished');
    server.sessions.set('ses_hand1', { id: 'ses_hand1', directory: worktree });
    server.send('session.created', { info: { id: 'ses_hand1', directory: worktree } });
    server.send('session.status', { sessionID: 'ses_hand1', status: { type: 'busy' } });
    await sandbox.waitForStatus(1, 'working');
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake opencode ["--session","ses_main1"]');
  });

  test('a resume opens the session the Thread used', async () => {
    const { worktree, server } = await watched();
    server.send('session.created', { info: { id: 'ses_main1', directory: worktree } });
    server.send('session.status', { sessionID: 'ses_main1', status: { type: 'busy' } });
    await sandbox.waitForStatus(1, 'working');
    expect((await sandbox.primum(['thread', 'stop', '1'])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'resume', '1'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake opencode ["--session","ses_main1"]');
  });
});

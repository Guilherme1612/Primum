import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Snapshot } from '../src/snapshot.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const cliManifest = join(repoRoot, 'cli', 'Cargo.toml');
const primumBin = join(repoRoot, 'cli', 'target', 'debug', process.platform === 'win32' ? 'primum.exe' : 'primum');
const serverMain = join(repoRoot, 'packages', 'server', 'src', 'main.ts');

export type Ran = { stdout: string; stderr: string; exitCode: number };

export type Sandbox = {
  home: string;
  repos: string;
  env: NodeJS.ProcessEnv;
  // `extraEnv` adds to the sandbox variables for this server only.
  startServer(extraEnv?: NodeJS.ProcessEnv): Promise<ChildProcess>;
  // `input` goes to stdin, which ends after it; `env` adds to the sandbox variables.
  primum(args: string[], cwd?: string, options?: { env?: NodeJS.ProcessEnv; input?: string }): Promise<Ran>;
  git(cwd: string, args: string[]): string;
  clone(name: string, parent?: string): string;
  logLines(): Record<string, unknown>[];
  terminalOutput(threadId: number): string;
  waitForOutput(threadId: number, text: string | RegExp): Promise<string>;
  type(threadId: number, text: string): Promise<void>;
  // The first event of `GET /events`, as the window gets it.
  snapshot(): Promise<Snapshot>;
  // The STATUS column of `primum thread list`: working, finished, needs-me or -.
  status(threadId: number): Promise<string>;
  waitForStatus(threadId: number, status: string): Promise<void>;
  cleanUp(): Promise<void>;
};

export function makeSandbox(): Sandbox {
  const home = mkdtempSync(join(tmpdir(), 'primum ç home-'));
  const repos = mkdtempSync(join(tmpdir(), 'primum ç repos-'));
  const gitConfig = join(repos, 'gitconfig');
  writeFileSync(gitConfig, '');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PRIMUM_HOME: home,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Primum Test',
    GIT_AUTHOR_EMAIL: 'test@primum.invalid',
    GIT_COMMITTER_NAME: 'Primum Test',
    GIT_COMMITTER_EMAIL: 'test@primum.invalid',
    PRIMUM_TEST_MODULES: '1',
    PRIMUM_TEST_DOWNLOADS: join(repos, 'Downloads'),
    // Keeps every server off this machine's own Agent config and Agent server.
    OPENCODE_CONFIG_DIR: join(repos, 'agent-config'),
    XDG_STATE_HOME: join(repos, 'agent-state'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  const servers: ChildProcess[] = [];
  let remote: string | undefined;

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  function bareRemote(): string {
    if (remote) return remote;
    remote = join(repos, 'remote.git');
    git(repos, ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const seed = join(repos, 'seed');
    git(repos, ['init', '--quiet', '--initial-branch=main', seed]);
    git(seed, ['commit', '--quiet', '--allow-empty', '-m', 'first']);
    git(seed, ['push', '--quiet', remote, 'main']);
    return remote;
  }

  return {
    home,
    repos,
    env,
    git,
    clone(name, parent = repos) {
      mkdirSync(parent, { recursive: true });
      const folder = join(parent, name);
      git(parent, ['clone', '--quiet', bareRemote(), folder]);
      return folder;
    },
    startServer(extraEnv = {}) {
      const child = spawn(process.execPath, [serverMain], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      servers.push(child);
      return new Promise((resolveStart, rejectStart) => {
        let output = '';
        const collect = (chunk: Buffer) => {
          output += chunk.toString('utf8');
          if (output.includes('Primum server is running')) resolveStart(child);
        };
        child.stdout?.on('data', collect);
        child.stderr?.on('data', collect);
        child.once('exit', (code) => rejectStart(new Error(`The server exited with ${code}: ${output}`)));
      });
    },
    primum(args, cwd = repos, options = {}) {
      return new Promise((resolveRun) => {
        const child = execFile(
          primumBin,
          args,
          { cwd, env: { ...env, ...options.env }, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => {
            const exitCode = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
            resolveRun({ stdout, stderr, exitCode });
          },
        );
        // A hook that exits before it reads makes the write fail; that is fine here.
        child.stdin?.on('error', () => {});
        child.stdin?.end(options.input ?? '');
      });
    },
    async type(threadId, text) {
      const { port, token } = JSON.parse(readFileSync(join(home, 'run.json'), 'utf8')) as { port: number; token: string };
      const response = await fetch(`http://127.0.0.1:${port}/threads/${threadId}/terminal/input`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ data: text }),
      });
      if (response.status !== 200) throw new Error(`Typing into the Thread ${threadId} got ${response.status}.`);
    },
    async snapshot() {
      const { port, token } = JSON.parse(readFileSync(join(home, 'run.json'), 'utf8')) as { port: number; token: string };
      const abort = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      try {
        for (;;) {
          const end = buffer.indexOf('\n\n');
          const data = end < 0 ? undefined : /^data: (.*)$/m.exec(buffer.slice(0, end))?.[1];
          if (data !== undefined) return JSON.parse(data) as Snapshot;
          const { value, done } = await reader.read();
          if (done) throw new Error('The event stream ended.');
          buffer += value;
        }
      } finally {
        abort.abort();
      }
    },
    async status(threadId) {
      const listed = await this.primum(['thread', 'list']);
      const row = new RegExp(`^${threadId} +\\S+ +\\S+ +\\S+ +(\\S+) `, 'm').exec(listed.stdout);
      if (!row?.[1]) throw new Error(`The Thread ${threadId} is not in the list:\n${listed.stdout}`);
      return row[1];
    },
    async waitForStatus(threadId, status) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const now = await this.status(threadId);
        if (now === status) return;
        if (Date.now() > deadline) throw new Error(`The Thread ${threadId} has the status ${now}, not ${status}.`);
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
    },
    logLines() {
      const folder = join(home, 'logs');
      return readdirSync(folder)
        .filter((name) => name.startsWith('server-') || name.startsWith('terminal-host-'))
        .flatMap((name) => readFileSync(join(folder, name), 'utf8').split('\n'))
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line));
    },
    terminalOutput(threadId) {
      const file = join(home, 'terminals', `thread-${threadId}.log`);
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    },
    async waitForOutput(threadId, text) {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const output = this.terminalOutput(threadId);
        if (typeof text === 'string' ? output.includes(text) : text.test(output)) return output;
        if (Date.now() > deadline) throw new Error(`The Thread ${threadId} did not print ${text}. It printed:\n${output.slice(-2000)}`);
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
    },
    async cleanUp() {
      await Promise.all(servers.map(stopProcess));
      await stopTerminalHost(home);
      // An Agent ends a moment after its pseudo console, and holds its Thread worktree until then.
      for (const folder of [home, repos]) rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

export function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    child.once('exit', () => resolveExit());
    child.kill('SIGKILL');
  });
}

export async function stopTerminalHost(home: string): Promise<void> {
  const file = join(home, 'terminal-host.json');
  if (!existsSync(file)) return;
  const { pid } = JSON.parse(readFileSync(file, 'utf8')) as { pid: number };
  rmSync(file, { force: true });
  try {
    process.kill(pid);
  } catch {
    return;
  }
  for (let tries = 0; tries < 100; tries++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

// The fake agent prints its own pid, as the pseudo console gives none.
export async function killLikeReboot(sandbox: Sandbox, agentThreads: readonly number[]): Promise<void> {
  const pidIn = (name: string) => (JSON.parse(readFileSync(join(sandbox.home, name), 'utf8')) as { pid: number }).pid;
  const agentPids = agentThreads.map((threadId) => Number(/fake agent pid (\d+)/.exec(sandbox.terminalOutput(threadId))?.[1]));
  for (const pid of [pidIn('run.json'), pidIn('terminal-host.json'), ...agentPids]) await killPid(pid);
}

async function killPid(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`${pid} is not a pid.`);
  try {
    process.kill(pid);
  } catch {
    return;
  }
  for (let tries = 0; tries < 100; tries++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`The process ${pid} did not end.`);
}

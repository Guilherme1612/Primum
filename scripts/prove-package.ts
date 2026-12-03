import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { windowsTool } from '../packages/server/src/home.ts';
import { bundled } from '../packages/server/src/programs.ts';
import { readRunFile } from '../packages/server/src/run-file.ts';
import { protocolVersion } from '../packages/server/src/terminal-protocol.ts';
import { parseLatest, sha512Of, toRelease } from '../packages/server/src/update.ts';
import { primumVersion } from '../packages/server/src/version.ts';
import { makeSandbox } from '../packages/server/test/harness.ts';

// Proves a Windows build of `npm run package -w @primum/window` without installing it:
// 1. Primum's own update reader accepts the release files the workflow would upload, and the
//    shipped code holds no test knob and no stand-in Agent.
// 2. The unpacked Primum.exe, with a sandbox home and user data folder, starts a server that
//    answers /health, a terminal host that runs from the runtime copy under the home, a
//    terminal in it, and the packaged `primum` program, and knows no stand-in Agent even with
//    PRIMUM_TEST_MODULES=1; then everything stops.
// The sandbox goes under the system temp folder (TEMP).

const root = join(import.meta.dirname, '..');
const release = join(root, 'packages', 'window', 'release');
const app = join(release, 'win-unpacked');
const version = primumVersion();
if (process.platform !== 'win32') throw new Error('This proof runs on Windows.');
if (version === undefined) throw new Error('packages/server/package.json has no version.');

const ok = (line: string) => process.stdout.write(`ok   ${line}\n`);
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
function check(passed: boolean, line: string): void {
  if (!passed) throw new Error(`FAILED: ${line}`);
  ok(line);
}

// 1. The release files.
const uploaded = readdirSync(release).filter((name) => /^latest.*\.yml$|\.(exe|zip|AppImage)$/.test(name));
const latest = parseLatest(readFileSync(join(release, 'latest.yml'), 'utf8'));
check(latest !== undefined, 'parseLatest reads latest.yml');
check(latest?.version === version, `latest.yml is for version ${version}`);
const listed = latest?.files.filter(({ url }) => url.endsWith('.exe')) ?? [];
check(listed.length === 1 && listed[0] !== undefined && uploaded.includes(listed[0].url), `latest.yml lists one installer, ${listed[0]?.url}, and it is uploaded`);
const installer = join(release, listed[0]?.url ?? '');
check((await sha512Of(installer)) === listed[0]?.sha512, 'the installer matches the SHA-512 hash in latest.yml');
const notes = execFileSync(process.execPath, [join(root, 'scripts', 'release-notes.ts'), `v${version}`], { encoding: 'utf8' });
const found = toRelease({ tag: `v${version}`, notes, assets: uploaded });
check(found?.version === version && found.protocol === protocolVersion, `the release v${version} reads as version ${version}, terminal host protocol ${protocolVersion}`);
check(found?.assets.length === uploaded.length, `every uploaded name passes the release file name pattern: ${uploaded.join(', ')}`);
let wrongTag = false;
try {
  execFileSync(process.execPath, [join(root, 'scripts', 'release-notes.ts'), 'v0.0.0-wrong'], { stdio: 'ignore' });
} catch {
  wrongTag = true;
}
check(wrongTag, 'release-notes.ts refuses a tag that is not the version');
// The window's code sits uncompressed in app.asar, so a byte search reaches it too.
const shipped = [join(app, 'resources', 'app.asar'), ...readdirSync(join(app, 'resources', 'bundle')).filter((name) => name.endsWith('.mjs')).map((name) => join(app, 'resources', 'bundle', name))];
for (const file of shipped) {
  const text = readFileSync(file).toString('latin1');
  const found = ['PRIMUM_TEST_', 'Fake agent', 'fake-agent'].filter((mark) => text.includes(mark));
  check(found.length === 0, `${relative(app, file)} holds no test knob and no stand-in Agent${found.length > 0 ? `, but it holds ${found.join(', ')}` : ''}`);
}

// 2. The unpacked app.
const sandbox = makeSandbox();
const { home, repos } = sandbox;
const fakeBin = join(repos, 'bin');
const userData = join(repos, 'user-data');
// The sandbox's test knobs stay set, PRIMUM_TEST_MODULES=1 too: a release reads none of them.
const env = { ...sandbox.env };
// The Agent is a copy of cmd.exe, so a real shell runs in its terminal; the PATH holds git
// and Windows only, so the packaged server reaches no other program (no release check).
mkdirSync(fakeBin);
copyFileSync(windowsTool('cmd.exe'), join(fakeBin, 'claude.exe'));
const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
// Git for Windows' cmd\git.exe puts its own shell on the PATH, which a local remote needs.
const gits = execFileSync(windowsTool('where.exe'), ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/);
const git = gits.find((path) => /\\cmd\\git\.exe$/i.test(path)) ?? gits[0] ?? '';
env[pathKey] = [fakeBin, dirname(git), windowsTool(''), dirname(windowsTool(''))].join(delimiter);
const runtimeFolder = join(home, 'runtime', version);
const staleCopy = join(home, 'runtime', '0.0.1');
mkdirSync(staleCopy, { recursive: true });
const project = sandbox.clone('proof');
const primum = join(home, 'bin', bundled.primum);
const run = (args: string[]) =>
  new Promise<{ stdout: string; stderr: string; code: number }>((resolve) =>
    execFile(primum, args, { cwd: repos, env, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) =>
      resolve({ stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0 }),
    ),
  );

const window = spawn(join(app, 'Primum.exe'), [`--user-data-dir=${userData}`], { env, stdio: 'ignore' });
let failure: unknown;
try {
  const health = await waitFor('the server to answer /health', async () => {
    const file = readRunFile(home);
    if (file === undefined) return undefined;
    const response = await fetch(`http://127.0.0.1:${file.port}/health`, { headers: { authorization: `Bearer ${file.token}` } }).catch(() => undefined);
    return response?.ok ? ((await response.json()) as { version: unknown; pid: number }) : undefined;
  });
  check(health.version === version, `the server answers /health with version ${String(health.version)}`);
  const server = (await processes()).find((one) => one.ProcessId === health.pid);
  check(
    sameText(server?.ExecutablePath, join(app, 'Primum.exe')) && (server?.CommandLine ?? '').includes(join(app, 'resources', 'bundle', bundled.server)),
    `the server runs the bundle: ${server?.CommandLine ?? '(not found)'}`,
  );
  check(existsSync(primum), `the server put the packaged primum program in ${relative(home, primum)}`);

  const help = await run(['help']);
  check(help.code === 0 && help.stdout.includes('primum thread new'), 'primum help answers from the server');
  const added = await run(['project', 'add', project]);
  check(added.code === 0, `primum project add: ${added.stdout.trim() || added.stderr.trim()}`);
  const started = await run(['thread', 'new', 'proof', '--agent', 'claude', '--title', 'Proof']);
  check(started.code === 0, `primum thread new: ${started.stdout.split('\n')[0] ?? ''}${started.stderr.trim()}`);

  const host = JSON.parse(readFileSync(join(home, 'terminal-host.json'), 'utf8')) as { pid: number };
  const hostProcess = (await processes()).find((one) => one.ProcessId === host.pid);
  check(sameText(hostProcess?.ExecutablePath, join(runtimeFolder, 'primum-runtime.exe')), `the terminal host runs from the runtime copy: ${hostProcess?.ExecutablePath ?? '(not found)'}`);
  check(!existsSync(staleCopy), 'the runtime copy of another version, which no process used, is gone');
  await sandbox.type(1, 'echo proof-%PRIMUM_THREAD%-ok\r');
  await sandbox.waitForOutput(1, 'proof-1-ok');
  ok('a shell runs in the Thread terminal and prints proof-1-ok');
  let held = false;
  try {
    renameSync(runtimeFolder, `${runtimeFolder}.moved`);
    renameSync(`${runtimeFolder}.moved`, runtimeFolder);
  } catch {
    held = true;
  }
  check(held, 'Windows refuses to move the runtime copy while the terminal host runs from it');
  const watcher = spawn(join(runtimeFolder, 'primum-runtime.exe'), [join(runtimeFolder, 'bundle', bundled.updateWatcher)], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
  const [watcherExit] = (await Promise.race([new Promise((resolve) => watcher.once('exit', (code) => resolve([code]))), sleep(20_000, ['timeout'])])) as [unknown];
  check(watcherExit === 0, 'the update watcher bundle runs from the runtime copy and ends with no update pending');
  const fake = await run(['thread', 'new', 'proof', '--agent', 'fake', '--title', 'Stand-in']);
  check(fake.code !== 0 && fake.stderr.includes('There is no Agent fake.'), `with PRIMUM_TEST_MODULES=1, primum thread new --agent fake is refused: ${fake.stderr.trim()}`);
  const list = await run(['thread', 'list']);
  check(list.code === 0 && /^1 /m.test(list.stdout), 'primum thread list shows the Thread');

  const stopped = await run(['stop', '--all']);
  check(stopped.code === 0, `primum stop --all: ${stopped.stdout.trim()}`);
  process.stdout.write(
    [
      `size installer ${listed[0]?.url}: ${mb(statSync(installer).size)}`,
      `size unpacked app: ${mb(folderBytes(app))}`,
      `size runtime copy ${relative(home, runtimeFolder)}: ${mb(folderBytes(runtimeFolder))}`,
      '',
    ].join('\n'),
  );
} catch (error) {
  failure = error;
}

// Stop the window, the server and the terminal host, then make sure nothing runs from the
// app, the sandbox or the stand-in Agent.
for (const pid of [window.pid, readRunFile(home)?.pid, readRunFile(home, 'terminal-host.json')?.pid]) {
  try {
    if (pid !== undefined) process.kill(pid);
  } catch {}
}
const ours = (path: string | null) => [app, home, repos].some((folder) => path?.toLowerCase().startsWith(folder.toLowerCase()));
let left = await processes();
for (let tries = 0; tries < 40 && left.some((one) => ours(one.ExecutablePath)); tries++) {
  await sleep(250);
  left = await processes();
}
const stragglers = left.filter((one) => ours(one.ExecutablePath));
for (const one of stragglers) {
  try {
    process.kill(one.ProcessId);
  } catch {}
}
await sandbox.cleanUp();
if (failure !== undefined) throw failure;
check(stragglers.length === 0, `no process is left${stragglers.map((one) => `, but ${one.ExecutablePath} ran`).join('')}`);
process.stdout.write('The package proof passed.\n');

type Running = { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null };

async function processes(): Promise<Running[]> {
  const powershell = windowsTool(join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const query = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
  const text = await new Promise<string>((resolve, reject) =>
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    ),
  );
  return JSON.parse(text) as Running[];
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`FAILED: waited 30 s for ${what}.`);
    await sleep(250);
  }
}

function sameText(one: string | null | undefined, other: string): boolean {
  return one?.toLowerCase() === other.toLowerCase();
}

function folderBytes(folder: string): number {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0);
}

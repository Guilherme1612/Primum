import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { arch, homedir, release, type as osType, version as osVersion } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { GitHostModule } from './git-host-module.ts';
import type { Answer } from './http.ts';
import { findProgram } from './launch.ts';
import { crashFolder, logDay, logFolder, scrub, type LogEvent } from './log.ts';
import type { Deps, Outcome, Parsed } from './outcome.ts';
import { primumVersion } from './version.ts';
import { zip, type ZipEntry } from './zip.ts';

const dayMs = 86_400_000;
const keepDays = 14;
const keepBytes = 200 * 1024 * 1024;
const keepDumps = 5;
const bundleDays = 3;
const summaryDays = 7;
const versionTimeoutMs = 10_000;

const logName = /^(?:server|terminal-host|window|primum)-(\d{4}-\d{2}-\d{2})\.jsonl$/;

type FileInfo = { name: string; path: string; bytes: number; modified: Date };
type LogFile = FileInfo & { day: string };

function fileInfo(folder: string, name: string): FileInfo | undefined {
  const path = join(folder, name);
  try {
    const stat = statSync(path);
    return stat.isFile() ? { name, path, bytes: stat.size, modified: stat.mtime } : undefined;
  } catch {
    return undefined;
  }
}

function namesIn(folder: string, recursive: boolean): string[] {
  try {
    return readdirSync(folder, { encoding: 'utf8', recursive });
  } catch {
    return [];
  }
}

// Oldest day first.
function logFiles(home: string): LogFile[] {
  const folder = logFolder(home);
  return namesIn(folder, false)
    .flatMap((name) => {
      const day = logName.exec(name)?.[1];
      const info = day === undefined ? undefined : fileInfo(folder, name);
      return day !== undefined && info ? [{ ...info, day }] : [];
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name));
}

// Newest first. The crash reporter keeps them in folders of its own.
function dumpFiles(home: string): FileInfo[] {
  const folder = crashFolder(home);
  return namesIn(folder, true)
    .filter((name) => name.toLowerCase().endsWith('.dmp'))
    .flatMap((name) => fileInfo(folder, name) ?? [])
    .sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

// A file that another process holds open stays until the next prune.
function remove(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {}
}

// Keeps the log files of the last 14 days, and while they pass 200 MB together deletes the
// oldest, never today's. Keeps the 5 newest crash dumps.
export function pruneLogs(home: string, now = Date.now()): void {
  const today = logDay(now);
  const first = logDay(now - (keepDays - 1) * dayMs);
  const kept = logFiles(home).filter((file) => {
    if (file.day >= first) return true;
    remove(file.path);
    return false;
  });
  let total = kept.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of kept) {
    if (total <= keepBytes || file.day === today) break;
    remove(file.path);
    total -= file.bytes;
  }
  for (const dump of dumpFiles(home).slice(keepDumps)) remove(dump.path);
}

export type DiagnosticsSaveParams = { crashDumps: boolean };

export function parseDiagnosticsSave(args: readonly string[]): Parsed<DiagnosticsSaveParams> {
  if (args.length === 0) return { ok: true, params: { crashDumps: false } };
  if (args.length === 1 && args[0] === '--crash-dumps') return { ok: true, params: { crashDumps: true } };
  return { ok: false, problem: 'It takes no argument but --crash-dumps.' };
}

export async function diagnosticsSave(params: DiagnosticsSaveParams, deps: Deps): Promise<Outcome> {
  const { path, dumps } = await saveBundle(params, downloadsFolder(), deps);
  const held = params.crashDumps ? `, and ${dumps} crash dump${dumps === 1 ? '' : 's'}` : '';
  return {
    result: 'ok',
    text: `Saved the Diagnostics bundle: ${path}\nIt holds the logs of the last ${bundleDays} days, the versions and settings.json${held}. Primum sends nothing: you choose who gets the file.`,
  };
}

// `POST /diagnostics` from the window, with `{crashDumps, folder}`: `folder` is the Downloads
// folder the system names. The answer is `{path}` of the zip.
export async function diagnosticsAnswer(body: unknown, deps: Deps): Promise<Answer> {
  const { crashDumps, folder } = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  if (typeof crashDumps !== 'boolean' || typeof folder !== 'string' || !isAbsolute(folder)) {
    return { status: 400, body: { error: 'expected {crashDumps: boolean, folder: absolute path}' } };
  }
  return { status: 200, body: { path: (await saveBundle({ crashDumps }, downloadsFolder(folder), deps)).path } };
}

// The zip holds the logs of the last 3 days, the versions and settings.json, and the crash
// dumps only when asked. Never the store, the saved terminal output or the run file.
async function saveBundle({ crashDumps }: DiagnosticsSaveParams, folder: string, deps: Deps): Promise<{ path: string; dumps: number }> {
  const now = new Date();
  const first = logDay(now.getTime() - (bundleDays - 1) * dayMs);
  const logs = logFiles(deps.home).filter((file) => file.day >= first);
  const settings = fileInfo(deps.home, 'settings.json');
  const dumps = crashDumps ? dumpFiles(deps.home) : [];
  const entries: ZipEntry[] = [
    ...logs.flatMap((file) => entryOf(`logs/${file.name}`, file)),
    { name: 'versions.json', data: Buffer.from(`${JSON.stringify(await versions(deps), null, 2)}\n`), modified: now },
    ...(settings ? entryOf('settings.json', settings) : []),
    ...dumps.flatMap((file) => entryOf(`crashes/${file.name.replaceAll('\\', '/')}`, file)),
  ];
  mkdirSync(folder, { recursive: true });
  return { path: writeNew(folder, `primum-diagnostics-${stamp(now)}`, zip(entries)), dumps: dumps.length };
}

function entryOf(name: string, file: FileInfo): ZipEntry[] {
  try {
    return [{ name, data: readFileSync(file.path), modified: file.modified }];
  } catch {
    return [];
  }
}

// `given`: the one the window names, which follows a Downloads folder the user moved.
// PRIMUM_TEST_DOWNLOADS sets it in tests.
function downloadsFolder(given?: string): string {
  const test = process.env['PRIMUM_TEST_DOWNLOADS'];
  if (process.env['PRIMUM_TEST_MODULES'] === '1' && test) return test;
  return given ?? join(homedir(), 'Downloads');
}

function writeNew(folder: string, base: string, data: Buffer): string {
  for (let n = 1; ; n += 1) {
    const path = join(folder, `${base}${n === 1 ? '' : `-${n}`}.zip`);
    try {
      writeFileSync(path, data, { flag: 'wx' });
      return path;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
}

function stamp(at: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}

async function versions({ primum, modules, hosts }: Deps): Promise<Record<string, unknown>> {
  const [program, git, agents, gitHosts] = await Promise.all([
    toolVersion(primum),
    toolVersion('git'),
    Promise.all(modules.map(async (module) => [module.id, await toolVersion(module.command, module.env)] as const)),
    Promise.all(hosts.map(async (module) => [module.id, await hostVersion(module)] as const)),
  ]);
  return {
    primum: primumVersion() ?? 'unknown',
    primumProgram: program,
    os: `${osType()} ${release()} (${osVersion()}) ${arch()}`,
    node: process.versions.node,
    electron: process.versions['electron'] ?? null,
    git,
    agents: Object.fromEntries(agents),
    gitHosts: Object.fromEntries(gitHosts),
  };
}

function toolVersion(command: string, env: Readonly<Record<string, string>> = {}): Promise<string> {
  const program = findProgram(command);
  if (program === undefined) return Promise.resolve('not found');
  if (/\.(cmd|bat)$/i.test(program)) return Promise.resolve('a batch file; not run');
  return firstLine(program, ['--version'], env);
}

function hostVersion(module: GitHostModule): Promise<string> {
  const start = module.start(findProgram);
  return start === undefined ? Promise.resolve('not found') : firstLine(start.program, [...start.args, ...module.versionArgs], module.env);
}

// The first line the program prints, with no shell.
function firstLine(program: string, args: readonly string[], env: Readonly<Record<string, string>>): Promise<string> {
  return new Promise((resolve) => {
    execFile(program, args, { env: { ...process.env, ...env }, timeout: versionTimeoutMs, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      const line = stdout.split(/\r?\n/).map((text) => text.trim()).find((text) => text !== '');
      resolve(error || line === undefined ? 'no answer' : scrub(line, 200));
    });
  });
}

// A line of an older Primum can lack a field its event has now; the summary skips what it
// cannot count.
type Line = LogEvent & { t: number };

function readLines(home: string, since: number): Line[] {
  const first = logDay(since);
  return logFiles(home)
    .filter((file) => file.day >= first)
    .flatMap((file) => {
      try {
        return readFileSync(file.path, 'utf8').split('\n');
      } catch {
        return [];
      }
    })
    .flatMap((row) => {
      const line = parseLine(row);
      return line && line.t >= since ? [line] : [];
    });
}

function parseLine(row: string): Line | undefined {
  if (row.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(row);
    if (typeof value === 'object' && value !== null && 't' in value && typeof value.t === 'number' && 'event' in value && typeof value.event === 'string') {
      return value as Line;
    }
  } catch {}
  return undefined;
}

// `targetMs`: the speed target of the spec; git calls have none.
type Timing = { name: string; targetMs?: number; values: number[] };

export function diagnosticsSummary(_params: Record<never, never>, { home }: Deps): Outcome {
  const now = Date.now();
  const since = now - summaryDays * dayMs;
  const lines = readLines(home, since);
  const where = <E extends Line['event']>(event: E, match: (line: Extract<Line, { event: E }>) => boolean = () => true) =>
    lines.filter((line): line is Extract<Line, { event: E }> => line.event === event).filter(match);
  const ms = ({ ms }: { ms: number }) => (Number.isFinite(ms) ? [ms] : []);
  const timings: Timing[] = [
    { name: 'Start-up', targetMs: 2_000, values: where('window-start', (line) => line.joined === true).flatMap(ms) },
    { name: 'Thread start', targetMs: 5_000, values: where('command', (line) => line.command === 'thread new' && line.result === 'ok').flatMap(ms) },
    { name: 'Hook round trip', targetMs: 50, values: where('hook', (line) => line.held === false).flatMap(ms) },
    { name: 'Git calls', values: where('git').flatMap(ms) },
  ];
  const counts: [string, number][] = [
    ['Stop on error', where('wait-open', (line) => line.kind === 'error').length],
    ['Crashes', where('uncaught').length + where('process-gone').length],
    ['Reader fallbacks', where('reader-drift').length],
    ['Update rollbacks', where('update', (line) => line.step === 'rolled-back').length],
  ];
  const rows = [
    ['', 'calls', 'p50', 'p95', 'target', ''],
    ...timings.map(({ name, targetMs, values }) => {
      const sorted = [...values].sort((a, b) => a - b);
      const p95 = percentile(sorted, 95);
      const target = targetMs === undefined ? '' : `under ${duration(targetMs)}`;
      const misses = targetMs !== undefined && p95 !== undefined && p95 >= targetMs;
      return [name, String(sorted.length), duration(percentile(sorted, 50)), duration(p95), target, misses ? 'misses' : ''];
    }),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const table = rows.map((row) => row.map((cell, column) => (column === 1 ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join('  ').trimEnd());
  const countWidth = Math.max(...counts.map(([name]) => name.length));
  return {
    result: 'ok',
    text: [
      `The last ${summaryDays} days, from ${logDay(since)} to ${logDay(now)} (UTC):`,
      '',
      ...table,
      '',
      ...counts.map(([name, count]) => `${name.padEnd(countWidth)}  ${count}`),
      '',
      'Start-up counts the windows that opened while the server ran. "misses": the p95 is not under its target.',
    ].join('\n'),
  };
}

// The nearest rank: the smallest value that `percent` of the values do not pass.
function percentile(sorted: readonly number[], percent: number): number | undefined {
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)];
}

function duration(ms: number | undefined): string {
  if (ms === undefined) return '-';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`;
}

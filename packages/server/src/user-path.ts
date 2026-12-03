import { execFile } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { windowsTool } from './home.ts';
import { testKnob } from './test-knobs.ts';

// The user's own PATH on Windows: the `Path` value of `HKCU\Environment`, which programs that
// start later read. Primum reads it unexpanded, so `%USERPROFILE%\bin` stays as it is, and
// writes it back as REG_EXPAND_SZ. A test names another key under HKCU with
// PRIMUM_TEST_USER_PATH_KEY.

const realKey = 'Environment';
const toolTimeoutMs = 30_000;
// The kinds of value Primum reads and writes: none yet, REG_SZ and REG_EXPAND_SZ.
const textKinds = ['None', 'String', 'ExpandString'];

// The PATH with `folder` added at its end; null when an entry already names that folder.
export function withFolderOnPath(path: string, folder: string, env: Readonly<Record<string, string | undefined>>): string | null {
  if (namesFolder(path, folder, env)) return null;
  const kept = path.replace(/[\s;]+$/, '');
  return kept.trim() === '' ? folder : `${kept};${folder}`;
}

// Entries match with no regard to case, a trailing slash, quotes, or `%VAR%` that `env` expands.
function namesFolder(path: string, folder: string, env: Readonly<Record<string, string | undefined>>): boolean {
  const wanted = sameness(folder, env);
  return path.split(delimiter).some((entry) => entry.trim() !== '' && sameness(entry, env) === wanted);
}

function sameness(entry: string, env: Readonly<Record<string, string | undefined>>): string {
  const names = new Map(Object.entries(env).map(([name, value]) => [name.toLowerCase(), value]));
  const expanded = entry.replace(/%([^%;]+)%/g, (whole, name: string) => names.get(name.toLowerCase()) ?? whole);
  return expanded.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase();
}

// Whether the folder of the primum program is on the PATH that a terminal opened later gets.
// `line`: what puts it there by hand on macOS and Linux; null on Windows, where `primum path
// add` does it. A PATH Windows does not give reads as off it.
export async function primumPathState(bin: string): Promise<{ on: boolean; line: string | null }> {
  if (process.platform === 'win32') return { on: await readUserPath().then((path) => namesFolder(path, bin, process.env)).catch(() => false), line: null };
  return { on: namesFolder(process.env['PATH'] ?? '', bin, process.env), line: `export PATH="${bin}:$PATH"` };
}

// Adds `folder` to the end of the user's PATH once, then tells running programs that it
// changed. Windows only. Throws when Windows refuses the read or the write.
export async function addToUserPath(folder: string): Promise<'added' | 'present'> {
  const changed = withFolderOnPath(await readUserPath(), folder, process.env);
  if (changed === null) return 'present';
  // .NET broadcasts WM_SETTINGCHANGE after it removes a user variable; this one never exists.
  const script =
    "$ErrorActionPreference='Stop'; $k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:PRIMUM_PATH_KEY); " +
    "$k.SetValue('Path', $env:PRIMUM_PATH_VALUE, [Microsoft.Win32.RegistryValueKind]::ExpandString); $k.Close(); " +
    "if ($env:PRIMUM_PATH_BROADCAST -eq '1') { [Environment]::SetEnvironmentVariable('PRIMUM_PATH_REFRESH', $null, 'User') }";
  await powerShell(script, { PRIMUM_PATH_KEY: userPathKey(), PRIMUM_PATH_VALUE: changed, PRIMUM_PATH_BROADCAST: testKnob('USER_PATH_KEY') === undefined ? '1' : '0' });
  return 'added';
}

// The key under HKCU, as `Environment`.
function userPathKey(): string {
  const knob = testKnob('USER_PATH_KEY');
  if (knob === undefined) return realKey;
  if (!/^HKCU\\[^\\]/.test(knob)) throw new Error(`The user PATH key must be under HKCU, not ${knob}.`);
  return knob.slice('HKCU\\'.length);
}

// PowerShell reads the value and its kind through .NET and prints the value as Base64 of its
// UTF-8 bytes, because a console prints through its code page and loses each letter outside
// it. Primum changes only a text value: a list value (REG_MULTI_SZ) read as text would lose
// its separators at the write.
async function readUserPath(): Promise<string> {
  const script =
    "$ErrorActionPreference='Stop'; $k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:PRIMUM_PATH_KEY); " +
    "$t= if ($k -and $k.GetValueNames() -contains 'Path') {[string]$k.GetValueKind('Path')} else {'None'}; " +
    "$v= if ($t -eq 'None') {''} else {[string]$k.GetValue('Path','','DoNotExpandEnvironmentNames')}; " +
    // The `path:` mark comes first, so an empty answer is never taken for an empty PATH.
    "[Console]::Out.Write('path:' + $t + ':' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)))";
  const printed = /^path:(\w+):(.*)$/.exec((await powerShell(script, { PRIMUM_PATH_KEY: userPathKey() })).trim());
  if (!printed) throw new Error('Windows gave no answer for your PATH.');
  const [, kind = '', value = ''] = printed;
  if (!textKinds.includes(kind)) throw new Error(`your PATH is stored as ${kind}, not as text, so Primum leaves it as it is. Add the folder by hand in the Windows settings for environment variables.`);
  return Buffer.from(value, 'base64').toString('utf8');
}

// The script is fixed text; every value goes in through the environment, never the command line.
function powerShell(script: string, env: Record<string, string>): Promise<string> {
  const program = windowsTool(join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  return new Promise((resolve, reject) => {
    execFile(
      program,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, ...env }, timeout: toolTimeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message));
        else resolve(stdout);
      },
    );
  });
}

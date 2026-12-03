import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parseToolCheck } from '../src/tool-check-view.ts';
import { makeSandbox, type Sandbox } from './harness.ts';

// `primum path add` against a key of its own under HKCU\Software, never the user's PATH.
const windows = process.platform === 'win32';
const tool = (exe: string) => join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', exe);
const powerShell = tool(join('WindowsPowerShell', 'v1.0', 'powershell.exe'));

let sandbox: Sandbox;
let key: string;
let realPathBefore: string;

// The value and its kind, read with no expansion and with every letter kept.
function readKey(subKey: string): { value: string; kind: string } {
  const script =
    '$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:TEST_KEY); ' +
    "$v=[string]$k.GetValue('Path','','DoNotExpandEnvironmentNames'); $t=[string]$k.GetValueKind('Path'); " +
    "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t + '|' + $v)))";
  const printed = execFileSync(powerShell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TEST_KEY: subKey },
    encoding: 'utf8',
    windowsHide: true,
  });
  const [kind = '', ...rest] = Buffer.from(printed.trim(), 'base64').toString('utf8').split('|');
  return { kind, value: rest.join('|') };
}

const testValue = () => readKey(key.slice('HKCU\\'.length));
const setValue = (value: string) => execFileSync(tool('reg.exe'), ['add', key, '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', value, '/f'], { windowsHide: true });
const realPath = () => JSON.stringify(readKey('Environment'));

function runFile(): { port: number; token: string } {
  return JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
}

async function primumRow() {
  const { port, token } = runFile();
  const response = await fetch(`http://127.0.0.1:${port}/tools`, { headers: { authorization: `Bearer ${token}` } });
  return parseToolCheck(await response.json())?.rows.find((row) => row.id === 'primum');
}

describe.runIf(windows)('primum path add', () => {
  beforeEach(async () => {
    realPathBefore = realPath();
    sandbox = makeSandbox();
    key = `HKCU\\Software\\Primum test ${Math.random().toString(36).slice(2)}`;
    sandbox.env['PRIMUM_TEST_USER_PATH_KEY'] = key;
    setValue('%USERPROFILE%\\tools;C:\\Ünïcode ç 中\\bin');
    await sandbox.startServer();
  });

  afterEach(async () => {
    await sandbox.cleanUp();
    execFileSync(tool('reg.exe'), ['delete', key, '/f'], { windowsHide: true, stdio: 'ignore' });
    expect(realPath()).toBe(realPathBefore);
  });

  test('adds the primum folder once, keeps %VAR% unexpanded and the kind REG_EXPAND_SZ, and a second run writes nothing', async () => {
    expect(await primumRow()).toMatchObject({ state: 'off-path', command: null, fix: 'path-add' });

    const added = await sandbox.primum(['path', 'add']);
    expect(added.exitCode).toBe(0);
    const bin = /^Added (.+) to your PATH\./.exec(added.stdout)?.[1] ?? '';
    expect([join(sandbox.home, 'bin'), join(realpathSync.native(sandbox.home), 'bin')]).toContain(bin);
    expect(testValue()).toEqual({ kind: 'ExpandString', value: `%USERPROFILE%\\tools;C:\\Ünïcode ç 中\\bin;${bin}` });
    expect(await primumRow()).toMatchObject({ state: 'ready', text: `${bin} is on your PATH.`, fix: null });

    // The same folder in another case and with a trailing slash: a write would change the value.
    const byHand = `${bin.toUpperCase()}\\;%USERPROFILE%\\tools`;
    setValue(byHand);
    const again = await sandbox.primum(['path', 'add']);
    expect(again).toEqual({ stdout: `${bin} is on your PATH already.\n`, stderr: '', exitCode: 0 });
    expect(testValue()).toEqual({ kind: 'ExpandString', value: byHand });
  });

  test('leaves a PATH that is a list value (REG_MULTI_SZ) as it is and says why', async () => {
    // reg.exe splits a REG_MULTI_SZ value at its separator, which `/s` names.
    execFileSync(tool('reg.exe'), ['add', key, '/v', 'Path', '/t', 'REG_MULTI_SZ', '/s', '|', '/d', 'C:|tools', '/f'], { windowsHide: true });
    const refused = await sandbox.primum(['path', 'add']);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('your PATH is stored as MultiString, not as text, so Primum leaves it as it is.');
    expect(testValue()).toEqual({ kind: 'MultiString', value: 'C: tools' });
    expect(await primumRow()).toMatchObject({ state: 'off-path' });
  });

  test('is refused for an Agent', async () => {
    expect((await sandbox.primum(['project', 'add', sandbox.clone('app')])).exitCode).toBe(0);
    expect((await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Path'])).exitCode).toBe(0);
    await sandbox.waitForOutput(1, 'fake agent started session');
    await sandbox.type(1, 'run path add\r');
    const output = await sandbox.waitForOutput(1, 'fake agent ran primum path add: exit 1');
    expect(output).toContain("An Agent's reach is its own Thread, so the Agent of the Thread 1 cannot run `primum path add`. Only the user can.");
    expect(testValue()).toEqual({ kind: 'ExpandString', value: '%USERPROFILE%\\tools;C:\\Ünïcode ç 中\\bin' });
  });
});

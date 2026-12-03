import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { readRunFile, writeRunFile } from '../src/run-file.ts';

// The server reads the terminal host's run file in a loop while the host writes it at its
// start; this reader reads far more often than the server does. Its pause is random: on
// Windows a pause shorter than a timer tick lasts the whole tick, as the writer's pause
// between two retries does, so a reader with such a fixed pause wakes with each retry and
// holds the file open for every one of them.
const reader = `
const { readRunFile } = await import(process.argv[1]);
const pause = new Int32Array(new SharedArrayBuffer(4));
process.stdout.write('reading\\n');
for (;;) {
  readRunFile(process.argv[2], 'terminal-host.json');
  Atomics.wait(pause, 0, 0, Math.random() * 30);
}
`;

test('a run file is written while another process reads it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'primum-run-file-'));
  const run = { version: 1 as const, pid: process.pid, port: 1, token: 'first', startedAt: new Date().toISOString() };
  writeRunFile(home, run, 'terminal-host.json');
  const runFileUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'run-file.ts')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', reader, runFileUrl, home], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => child.once('exit', resolve));
  try {
    await Promise.race([new Promise((resolve) => child.stdout.once('data', resolve)), ended.then(() => expect.fail('The reader ended.'))]);
    for (let index = 0; index < 100; index++) writeRunFile(home, { ...run, token: `token-${index}` }, 'terminal-host.json');
    expect(readRunFile(home, 'terminal-host.json')?.token).toBe('token-99');
  } finally {
    child.kill();
    await ended;
    rmSync(home, { recursive: true, force: true });
  }
});

import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeInstaller } from './fake-release.ts';

// Stands in for the Primum installer. It notes each run in `<folder>/installs.jsonl`, then
// starts what the installer file names.

const programs = { server: join(import.meta.dirname, '..', 'src', 'main.ts'), 'slow-server': join(import.meta.dirname, 'fake-slow-server.ts') };
const [folder = '', file = '', ...args] = process.argv.slice(2);
appendFileSync(join(folder, 'installs.jsonl'), `${JSON.stringify([file, ...args])}\n`);
const { version, starts } = JSON.parse(readFileSync(file, 'utf8')) as FakeInstaller;
if (starts !== 'nothing') {
  spawn(process.execPath, [programs[starts]], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, PRIMUM_TEST_VERSION: version } }).unref();
}

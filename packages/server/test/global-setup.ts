import { execFileSync } from 'node:child_process';
import { buildFakeHostLauncher } from '../src/modules/fake-git-host.ts';
import { cliManifest } from './harness.ts';

export default function buildPrimumCommand(): void {
  execFileSync('cargo', ['build', '--quiet', '--manifest-path', cliManifest], { stdio: 'inherit', windowsHide: true });
  buildFakeHostLauncher();
}

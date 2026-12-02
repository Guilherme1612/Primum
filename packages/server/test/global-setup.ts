import { execFileSync } from 'node:child_process';
import { cliManifest } from './harness.ts';

export default function buildPrimumCommand(): void {
  execFileSync('cargo', ['build', '--quiet', '--manifest-path', cliManifest], { stdio: 'inherit', windowsHide: true });
}

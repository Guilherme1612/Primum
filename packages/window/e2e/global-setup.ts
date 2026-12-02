import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import buildPrimumCommand from '../../server/test/global-setup.ts';

export default function buildAll(): void {
  execFileSync(process.execPath, [join(import.meta.dirname, '..', 'build.ts')], { stdio: 'inherit', windowsHide: true });
  buildPrimumCommand();
}

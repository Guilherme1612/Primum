import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Log } from './log.ts';

const program = process.platform === 'win32' ? 'primum.exe' : 'primum';
const carried = join(import.meta.dirname, '..', '..', '..', 'cli', 'target', 'debug', program);

export function installPrimum(home: string, log: Log): string {
  const bin = join(home, 'bin');
  const target = join(bin, program);
  if (!existsSync(carried)) {
    log.write({ event: 'primum-install', result: 'missing' });
    return target;
  }
  const content = readFileSync(carried);
  if (existsSync(target) && readFileSync(target).equals(content)) return target;
  try {
    mkdirSync(bin, { recursive: true });
    const next = `${target}.new`;
    writeFileSync(next, content, { mode: 0o755 });
    try {
      renameSync(next, target);
    } catch {
      // Windows cannot replace a program while it runs (a hook in flight), but it can
      // move it aside.
      const old = `${target}.old`;
      rmSync(old, { force: true });
      renameSync(target, old);
      renameSync(next, target);
    }
  } catch {
    log.write({ event: 'primum-install', result: 'failed' });
    return target;
  }
  log.write({ event: 'primum-install', result: 'ok' });
  return target;
}

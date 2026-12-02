import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Log } from './log.ts';
import { bundled, programs } from './programs.ts';

export function installPrimum(home: string, log: Log): string {
  const bin = join(home, 'bin');
  const target = join(bin, bundled.primum);
  if (!existsSync(programs.primum)) {
    log.write({ event: 'primum-install', result: 'missing' });
    return target;
  }
  const content = readFileSync(programs.primum);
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

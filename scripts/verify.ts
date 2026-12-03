import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `npm run verify`: run every check in order. When all pass, write a stamp: the tree hash of
// exactly what was tested. The pre-push hook skips a repeat run when HEAD's tree equals the stamp.
// The stamp lives in the git dir, so it is never part of the work tree it describes.

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

export const stampPath = () => resolve(git('rev-parse', '--git-path', 'primum-verified'));

export function readStamp(): string {
  try {
    return readFileSync(stampPath(), 'utf8').trim();
  } catch {
    return '';
  }
}

// Tree hash of the work tree, untracked files included and ignored files left out. A temporary
// index keeps the real index untouched. It starts from HEAD so that a file keeps its committed
// mode (Windows has no executable bit, and a fresh add would turn 100755 into 100644).
function workTreeHash(): string {
  const folder = mkdtempSync(join(tmpdir(), 'primum-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(folder, 'index') };
    execFileSync('git', ['read-tree', 'HEAD'], { env, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { env, stdio: 'ignore' });
    return execFileSync('git', ['write-tree'], { env, encoding: 'utf8' }).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function run(): never {
  const before = workTreeHash();
  for (const script of ['check', 'test', 'test:e2e']) {
    const result = spawnSync(`npm run ${script}`, { shell: true, stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  if (workTreeHash() === before) {
    writeFileSync(stampPath(), `${before}\n`);
  } else {
    console.error('verify: the work tree changed while the checks ran, so no stamp was written.');
  }
  process.exit(0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) run();

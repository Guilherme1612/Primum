import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readStamp } from './verify.ts';

// Git pre-push hook: stdin lines are `<local ref> <local sha> <remote ref> <remote sha>`.
// Refuse a push that is not HEAD, or a dirty tree. Then run the whole verify command, unless the
// verify stamp already names HEAD's tree.

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const refuse = (message: string): never => {
  console.error(`pre-push: refused. ${message}`);
  process.exit(1);
};

const head = git('rev-parse', 'HEAD');
const pushed = readFileSync(0, 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => line.trim().split(/\s+/))
  .filter(([, localSha]) => !/^0+$/.test(localSha ?? ''));

if (pushed.length === 0) process.exit(0); // only deletes: no commit is pushed

for (const [localRef, localSha] of pushed) {
  // An annotated tag's sha is the tag object, so compare the commit it points to.
  if (git('rev-parse', `${localSha}^{commit}`) !== head) {
    refuse(`${localRef} is not the checked-out commit, so the checks would not test it. Check out ${localRef} and push from there.`);
  }
}

if (git('status', '--porcelain') !== '') {
  refuse('The working tree has uncommitted or untracked files, so the checks would not test what is pushed. Commit or stash your changes, then push again.');
}

if (readStamp() === git('rev-parse', 'HEAD^{tree}')) {
  console.error('pre-push: skipping the checks; npm run verify already passed on this exact tree.');
  process.exit(0);
}

console.error('pre-push: running all checks (npm run verify); this takes several minutes.');
const result = spawnSync('npm run verify', { shell: true, stdio: 'inherit' });
process.exit(result.status ?? 1);

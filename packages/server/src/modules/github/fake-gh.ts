import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeRelease } from '../../../test/fake-release.ts';
import { fakeCallsFile, readFakeState, writeFakeState, type FakePullRequest, type FakeState } from './fake-state.ts';

const [folder = '', ...args] = process.argv.slice(2);
appendFileSync(join(folder, fakeCallsFile), `${JSON.stringify(args)}\n`);
let state = readFakeState(folder);
if (args[0] === 'auth' && args[1] === 'login') signIn();
else process.exitCode = answer();

// The sign-in the Tool check opens in a terminal: it must run with prompts on, and it waits
// for a key as the real one does.
function signIn(): void {
  process.stdout.write('fake gh: auth login\n');
  if (process.env['GH_PROMPT_DISABLED'] === '1') {
    process.exitCode = fail('fake gh: auth login cannot ask with GH_PROMPT_DISABLED set.');
    return;
  }
  process.stdout.write('fake gh: press Enter to sign in\n');
  process.stdin.once('data', () => {
    save({ ...state, signedIn: true });
    process.stdout.write('fake gh: signed in\n');
    process.exit(0);
  });
}

function answer(): number {
  if (process.env['GH_PROMPT_DISABLED'] !== '1') return fail('fake gh: GH_PROMPT_DISABLED is not set, so the real gh could prompt.');
  const [first, second] = args;
  const failing = state.fail;
  if (failing !== null && `${first} ${second}` === failing.sub) {
    save({ ...state, fail: failing.passesFirst === 0 ? null : { ...failing, passesFirst: failing.passesFirst - 1 } });
    if (failing.passesFirst === 0) return fail(failing.stderr);
  }
  if (first === 'auth' && second === 'status') {
    if (!state.signedIn) return fail('You are not logged into any GitHub hosts. To log in, run: gh auth login');
    return say('github.com\n  Logged in to github.com account primum-test (keyring)');
  }
  if (!state.signedIn) return fail('To get started with GitHub CLI, please run:  gh auth login', 4);
  if (first === 'repo' && second === 'view') {
    const { methods } = state;
    return say(JSON.stringify({ mergeCommitAllowed: methods.includes('merge'), squashMergeAllowed: methods.includes('squash'), rebaseMergeAllowed: methods.includes('rebase') }));
  }
  if (first === 'api') return say(JSON.stringify(state.rules));
  if (first === 'release' && second === 'view') return releaseView();
  if (first === 'release' && second === 'download') return releaseDownload();
  if (first !== 'pr') return fail(`fake gh: unknown command ${first ?? ''}`);
  switch (second) {
    case 'list':
      return list();
    case 'create':
      return create();
    case 'edit':
      return edit();
    case 'ready':
      return ready();
    case 'merge':
      return merge();
    default:
      return fail(`fake gh: unknown command pr ${second ?? ''}`);
  }
}

function list(): number {
  const branch = option('--head');
  const found = state.pullRequests.filter((pr) => pr.branch === branch).reverse();
  return say(
    JSON.stringify(
      found.map((pr) => ({
        number: pr.number,
        url: urlOf(pr),
        title: pr.title,
        body: pr.body,
        isDraft: pr.draft,
        state: pr.state,
        headRefOid: headOf(pr) ?? '',
        baseRefName: pr.base,
        isCrossRepository: false,
        latestReviews: pr.approvals.map((login) => ({ author: { login }, state: 'APPROVED' })),
        statusCheckRollup: pr.checks.map(({ name, conclusion }) => ({
          __typename: 'CheckRun',
          name,
          status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
          conclusion: conclusion ?? '',
        })),
        mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision,
        closedAt: pr.closedAt,
      })),
    ),
  );
}

function create(): number {
  const branch = option('--head') ?? '';
  const base = option('--base') ?? 'main';
  if (tipOnRemote(branch) === null) return fail('pull request create failed: GraphQL: Head sha can\'t be blank, Head ref must be a branch (createPullRequest)');
  const open = state.pullRequests.find((pr) => pr.branch === branch && pr.state === 'OPEN');
  if (open) return fail(`a pull request for branch "${branch}" into branch "${base}" already exists:\n${urlOf(open)}`);
  const pr: FakePullRequest = {
    number: state.pullRequests.reduce((most, one) => Math.max(most, one.number), 0) + 1,
    branch,
    base,
    title: option('--title') ?? '',
    body: bodyOption() ?? '',
    draft: args.includes('--draft'),
    state: 'OPEN',
    headRefOid: null,
    closedAt: null,
    approvals: [],
    checks: [],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: '',
  };
  save({ ...state, pullRequests: [...state.pullRequests, pr] });
  return say(urlOf(pr));
}

function edit(): number {
  const pr = numbered();
  if (!pr) return fail('GraphQL: Could not resolve to a PullRequest with the number given.');
  const body = bodyOption();
  change(pr.number, { title: option('--title') ?? pr.title, body: body ?? pr.body });
  return say(urlOf(pr));
}

function ready(): number {
  const pr = numbered();
  if (!pr) return fail('GraphQL: Could not resolve to a PullRequest with the number given.');
  change(pr.number, { draft: args.includes('--undo') });
  return say(`Pull request #${pr.number} is ${args.includes('--undo') ? 'converted to draft' : 'marked as ready for review'}`);
}

function merge(): number {
  const pr = numbered();
  if (!pr || pr.state !== 'OPEN') return fail(`Pull request #${args[2] ?? ''} is not open`);
  const method = (['merge', 'squash', 'rebase'] as const).find((one) => args.includes(`--${one}`));
  if (method === undefined) return fail('--merge, --rebase, or --squash required when not running interactively');
  if (!state.methods.includes(method)) return fail(`GraphQL: ${method} merges are not allowed on this repository. (mergePullRequest)`);
  const head = headOf(pr);
  if (option('--match-head-commit') !== head) return fail('GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)');
  if (pr.draft || pr.mergeable === 'CONFLICTING' || ['BLOCKED', 'BEHIND', 'DIRTY', 'UNKNOWN'].includes(pr.mergeStateStatus)) {
    return fail(`X Pull request #${pr.number} is not mergeable: the base branch policy prohibits the merge.`);
  }
  change(pr.number, { state: 'MERGED', headRefOid: head, closedAt: new Date().toISOString() });
  return say(`Merged pull request #${pr.number}`);
}

function released(): FakeRelease | undefined {
  const tag = args[2];
  return tag === undefined || tag.startsWith('-') ? state.releases.at(-1) : state.releases.find((release) => release.tag === tag);
}

function releaseView(): number {
  const release = released();
  if (!release) return fail('release not found');
  return say(JSON.stringify({ tagName: release.tag, body: release.body, assets: release.assets.map(({ name, content }) => ({ name, size: content.length })) }));
}

// It writes the asset under the name the release gives, as the real one does.
function releaseDownload(): number {
  const release = released();
  if (!release) return fail('release not found');
  const asset = release.assets.find(({ name }) => name === option('--pattern'));
  if (!asset) return fail('no assets match the file pattern');
  writeFileSync(join(option('--dir') ?? '.', asset.name), asset.content);
  return 0;
}

function option(name: string): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === name) return args[index + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

function bodyOption(): string | undefined {
  const file = option('--body-file');
  return file === '-' ? readFileSync(0, 'utf8') : option('--body');
}

function numbered(): FakePullRequest | undefined {
  return state.pullRequests.find((pr) => String(pr.number) === args[2]);
}

function change(number: number, fields: Partial<FakePullRequest>): void {
  save({ ...state, pullRequests: state.pullRequests.map((pr) => (pr.number === number ? { ...pr, ...fields } : pr)) });
}

function save(next: FakeState): void {
  state = next;
  writeFakeState(folder, next);
}

function urlOf(pr: FakePullRequest): string {
  return `${state.repoUrl}/pull/${pr.number}`;
}

function headOf(pr: FakePullRequest): string | null {
  return pr.headRefOid ?? tipOnRemote(pr.branch);
}

function tipOnRemote(branch: string): string | null {
  if (state.remote === null || branch === '') return null;
  try {
    return execFileSync('git', ['--git-dir', state.remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return null;
  }
}

function say(text: string): number {
  process.stdout.write(`${text}\n`);
  return 0;
}

function fail(text: string, code = 1): number {
  process.stderr.write(`${text}\n`);
  return code;
}

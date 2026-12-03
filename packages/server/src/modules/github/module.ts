import { HostFailure, isMergeMethod, mergeMethods, type Check, type CheckState, type GitHostModule, type HostContext, type MergeMethod } from '../../git-host-module.ts';
import { errorText, hostReader, isRecord, type Json } from '../../host-reader.ts';
import type { ReleaseSource } from '../../update.ts';

const { must, drift, parseJson, record, text, list, id } = hostReader('gh', {
  missing: 'Primum could not find gh, the GitHub CLI.',
  drift: 'gh answered in a shape Primum does not know. Update gh, then run this again.',
});
const hostname = 'github.com';
const name = /^[A-Za-z0-9_.-]+$/;
const listFields = [
  'number', 'url', 'title', 'body', 'isDraft', 'state', 'headRefOid', 'baseRefName', 'isCrossRepository', 'latestReviews',
  'statusCheckRollup', 'mergeable', 'mergeStateStatus', 'reviewDecision', 'closedAt',
].join(',');
const settingOf = { merge: 'mergeCommitAllowed', squash: 'squashMergeAllowed', rebase: 'rebaseMergeAllowed' } as const satisfies Record<MergeMethod, string>;

export const github: GitHostModule = {
  id: 'github',
  displayName: 'GitHub',
  cli: 'gh',
  install: {
    win32: 'winget install --id GitHub.cli --source winget',
    darwin: 'brew install gh',
    linux: { page: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md' },
  },
  signIn: ['auth', 'login'],
  start(find) {
    const program = find(process.platform === 'win32' ? 'gh.exe' : 'gh');
    return program === undefined ? undefined : { program, args: [] };
  },
  versionArgs: ['--version'],
  env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_TELEMETRY: 'false' },
  asksOutward: false,
  claims,
  async check({ run }) {
    const status = await run(['auth', 'status'], [`--hostname=${hostname}`, '--active']);
    if (status.kind === 'missing') return { state: 'missing', hint: 'Primum could not find gh, the GitHub CLI. Install it from https://cli.github.com, then run this again.' };
    if (status.kind === 'failed') return { state: 'signed-out', hint: signedOutHint(status.stderr) };
    return { state: 'ready' };
  },
  async pullRequest(context, branch) {
    const listed = parseJson(await must(context, ['pr', 'list'], ['-R', context.repo, `--head=${branch}`, '--state=all', '--limit=20', `--json=${listFields}`]));
    if (!Array.isArray(listed)) throw drift();
    const own = listed.map(parseListed).filter((item) => !item.crossRepository);
    const found = own.find((item) => item.state === 'OPEN') ?? own[0];
    if (found === undefined) return null;
    const base = { number: found.number, url: found.url, title: found.title, body: found.body, draft: found.draft, headCommit: found.headCommit, approvals: found.approvals, checks: found.checks };
    if (found.state !== 'OPEN') return { ...base, state: found.state === 'MERGED' ? 'merged' : 'closed', endedAt: text(found.closedAt) };
    const methods = await allowedMethods(context, found.base);
    return { ...base, state: 'open', methods, blocked: blockedBy(found, methods) };
  },
  async create(context, { branch, base, title, body, draft }) {
    const args = ['-R', context.repo, `--head=${branch}`, `--base=${base}`, `--title=${title}`, '--body-file=-', ...(draft ? ['--draft'] : [])];
    await must(context, ['pr', 'create'], args, body ?? '');
  },
  async update(context, pullRequest, { title, body, draft }) {
    const number = String(pullRequest.number);
    await must(context, ['pr', 'edit'], [number, '-R', context.repo, `--title=${title}`, ...(body === null ? [] : ['--body-file=-'])], body ?? undefined);
    if (draft !== pullRequest.draft) await must(context, ['pr', 'ready'], [number, '-R', context.repo, ...(draft ? ['--undo'] : [])]);
  },
  async merge(context, pullRequest, method) {
    await must(context, ['pr', 'merge'], [String(pullRequest.number), '-R', context.repo, `--${method}`, `--match-head-commit=${pullRequest.headCommit}`]);
  },
};

// Where Primum publishes its own releases.
const releaseRepo = 'Guilherme1612/primum';

export const githubReleases: ReleaseSource = {
  async read(run, tag) {
    const args = [...(tag === null ? [] : [tag]), '-R', releaseRepo, '--json=tagName,body,assets'];
    const shown = record(parseJson(await must({ run, repo: releaseRepo }, ['release', 'view'], args)));
    return {
      tag: text(shown['tagName']),
      notes: typeof shown['body'] === 'string' ? shown['body'] : '',
      assets: list(shown['assets']).map((asset) => text(record(asset)['name'])),
    };
  },
  async download(run, tag, name, folder) {
    await must({ run, repo: releaseRepo }, ['release', 'download'], [tag, '-R', releaseRepo, `--pattern=${name}`, `--dir=${folder}`, '--clobber']);
  },
  async access(run) {
    const shown = await run(['repo', 'view'], [releaseRepo, '--json=name']);
    if (shown.kind === 'missing') throw new HostFailure('Primum could not find gh, the GitHub CLI.');
    if (shown.kind === 'ok') return { ok: true, note: `Signed in, and this account can read ${releaseRepo}, where Primum's updates come from.` };
    if (!/Could not resolve to a Repository/i.test(shown.stderr)) return { ok: false, hint: signedOutHint(shown.stderr) };
    return {
      ok: false,
      hint: `gh is signed in, but this account cannot read ${releaseRepo}, where Primum's updates come from. Ask its owner for access, or sign in with another account.`,
    };
  },
};

// gh names `gh auth login` when it has no account or its token is no longer good; any other
// failure, such as no network or a run past the time limit, shows as gh gave it.
function signedOutHint(stderr: string): string {
  if (/gh auth login/.test(stderr)) return 'gh is not signed in to github.com. Run `gh auth login`, then run this again.';
  return `gh could not check github.com: ${errorText(stderr)}`;
}

function claims(remoteUrl: string): string | null {
  const scp = /^(?:[^@/:]+@)?github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remoteUrl);
  let parts: (string | undefined)[];
  if (scp) {
    parts = [scp[1], scp[2]];
  } else {
    let url: URL;
    try {
      url = new URL(remoteUrl);
    } catch {
      return null;
    }
    if (!['https:', 'ssh:'].includes(url.protocol) || url.hostname.toLowerCase() !== hostname || url.port !== '') return null;
    parts = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  }
  const [owner, repo, ...extra] = parts;
  if (owner === undefined || repo === undefined || extra.length > 0 || !name.test(owner) || !name.test(repo)) return null;
  return `${hostname}/${owner}/${repo}`;
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw drift();
  return value;
}

type Listed = {
  number: number;
  url: string;
  title: string;
  body: string;
  draft: boolean;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headCommit: string;
  base: string;
  crossRepository: boolean;
  approvals: string[];
  checks: Check[];
  mergeable: string;
  mergeState: string;
  reviewDecision: string;
  closedAt: unknown;
};

function parseListed(value: unknown): Listed {
  const item = record(value);
  const { state } = item;
  if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED') throw drift();
  return {
    number: id(item['number']),
    url: text(item['url']),
    title: text(item['title']),
    body: text(item['body']),
    draft: flag(item['isDraft']),
    state,
    headCommit: text(item['headRefOid']),
    base: text(item['baseRefName']),
    crossRepository: flag(item['isCrossRepository']),
    approvals: list(item['latestReviews']).map(record).filter((review) => review['state'] === 'APPROVED').map(reviewer),
    checks: list(item['statusCheckRollup']).map(parseCheck),
    mergeable: text(item['mergeable']),
    mergeState: text(item['mergeStateStatus']),
    reviewDecision: text(item['reviewDecision'] ?? ''),
    closedAt: item['closedAt'],
  };
}

// A deleted account reviews as no author.
function reviewer(review: Json): string {
  const { author } = review;
  return isRecord(author) && typeof author['login'] === 'string' && author['login'] !== '' ? author['login'] : 'ghost';
}

function parseCheck(value: unknown): Check {
  const item = record(value);
  if (item['__typename'] === 'CheckRun') {
    const status = text(item['status']);
    const conclusion = text(item['conclusion'] ?? '');
    const state: CheckState =
      status !== 'COMPLETED' ? 'pending' : conclusion === 'SUCCESS' ? 'passed' : conclusion === 'SKIPPED' || conclusion === 'NEUTRAL' ? 'skipped' : 'failed';
    return { name: text(item['name']), state };
  }
  if (item['__typename'] === 'StatusContext') {
    const status = text(item['state']);
    const state: CheckState = status === 'SUCCESS' ? 'passed' : status === 'PENDING' || status === 'EXPECTED' ? 'pending' : 'failed';
    return { name: text(item['context']), state };
  }
  throw drift();
}

// A `pull_request` rule may list the allowed methods, and `required_linear_history` forbids a merge commit.
async function allowedMethods(context: HostContext, base: string): Promise<MergeMethod[]> {
  const path = `repos/${context.repo.slice(hostname.length + 1)}/rules/branches/${encodeURIComponent(base)}`;
  const [shown, rules] = await Promise.all([
    must(context, ['repo', 'view'], [context.repo, `--json=${Object.values(settingOf).join(',')}`]),
    context.run(['api'], [`--hostname=${hostname}`, path]),
  ]);
  const settings = record(parseJson(shown));
  let methods = mergeMethods.filter((method) => flag(settings[settingOf[method]]));
  // A token that may not read the rules still merges; GitHub itself then refuses a method the rules forbid.
  if (rules.kind !== 'ok') return methods;
  for (const rule of list(parseJson(rules.stdout)).map(record)) {
    if (rule['type'] === 'required_linear_history') methods = methods.filter((method) => method !== 'merge');
    if (rule['type'] !== 'pull_request' || !isRecord(rule['parameters'])) continue;
    const allowed = rule['parameters']['allowed_merge_methods'];
    if (allowed === undefined) continue;
    const named = list(allowed).filter(isMergeMethod);
    methods = methods.filter((method) => named.includes(method));
  }
  return methods;
}

function blockedBy(found: Listed, methods: readonly MergeMethod[]): string | null {
  const failed = found.checks.find((check) => check.state === 'failed');
  const pending = found.checks.find((check) => check.state === 'pending');
  if (found.draft) return 'It is a draft. Mark it ready for review first.';
  if (found.mergeable === 'CONFLICTING' || found.mergeState === 'DIRTY') return `It has conflicts with ${found.base}. Merge ${found.base} in or rebase, then push.`;
  if (methods.length === 0) return `The repo settings and the rules of ${found.base} allow no merge method that both accept.`;
  switch (found.mergeState) {
    case 'CLEAN':
    case 'UNSTABLE':
    case 'HAS_HOOKS':
      return null;
    case 'BEHIND':
      return `The rules of ${found.base} need the branch to be up to date. Merge ${found.base} in or rebase, then push.`;
    case 'UNKNOWN':
      return 'GitHub is still checking whether it can merge. Look again in a moment.';
    case 'DRAFT':
      return 'It is a draft. Mark it ready for review first.';
    case 'BLOCKED':
      if (found.reviewDecision === 'CHANGES_REQUESTED') return 'A reviewer asked for changes.';
      if (found.reviewDecision === 'REVIEW_REQUIRED') return 'It needs an approving review.';
      if (failed) return `The check ${failed.name} failed.`;
      if (pending) return `The check ${pending.name} has not finished.`;
      return `The rules of ${found.base} stop the merge. Open the pull request in the browser to see why.`;
    default:
      return `GitHub gives the merge state ${found.mergeState}, which Primum does not know, so it does not merge.`;
  }
}

import { HostFailure, isMergeMethod, mergeMethods, type Check, type CheckState, type GitHostModule, type HostContext, type MergeMethod } from '../../git-host-module.ts';
import { maskUrlCredentials } from '../../git.ts';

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
  env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' },
  claims,
  async check({ run }) {
    const status = await run(['auth', 'status'], [`--hostname=${hostname}`, '--active']);
    if (status.kind === 'missing') return { state: 'missing', hint: 'Primum could not find gh, the GitHub CLI. Install it from https://cli.github.com, then run this again.' };
    if (status.kind === 'failed') return { state: 'signed-out', hint: 'gh is not signed in to github.com. Run `gh auth login`, then run this again.' };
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

async function must(context: HostContext, words: readonly [string, ...string[]], args: readonly string[], input?: string): Promise<string> {
  const result = await context.run(words, args, input);
  if (result.kind === 'ok') return result.stdout;
  if (result.kind === 'missing') throw new HostFailure('Primum could not find gh, the GitHub CLI.');
  const line = result.stderr.split(/\r?\n/).map((text) => text.trim()).find((text) => text !== '') ?? `it exited with ${result.exit ?? 'no code'}`;
  throw new HostFailure(`gh ${words.join(' ')} failed: ${maskUrlCredentials(line).slice(0, 500)}`);
}

function drift(): HostFailure {
  return new HostFailure('gh answered in a shape Primum does not know. Update gh, then run this again.');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw drift();
  }
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Json {
  if (!isRecord(value)) throw drift();
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw drift();
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw drift();
  return value;
}

function list(value: unknown): unknown[] {
  if (value === null) return [];
  if (!Array.isArray(value)) throw drift();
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
  const { number, state } = item;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) throw drift();
  if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED') throw drift();
  return {
    number,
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

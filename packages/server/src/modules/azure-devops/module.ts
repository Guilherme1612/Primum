import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HostFailure, mergeMethods, type Check, type CheckState, type GitHostModule, type HostContext, type MergeMethod,
} from '../../git-host-module.ts';
import { hostReader, isRecord, type Json } from '../../host-reader.ts';

const { must, drift, parseJson, record, text, list, id } = hostReader('az', {
  missing: 'Primum could not find az, the Azure CLI.',
  drift: 'az answered in a shape Primum does not know. Update az and its azure-devops extension, then run this again.',
});
const hostname = 'dev.azure.com';
const descriptionMost = 4000;
const mergeTypePolicy = 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab';
const strategyOf = { merge: 'noFastForward', squash: 'squash', rebase: 'rebase' } as const satisfies Record<MergeMethod, string>;
const settingOf = { merge: 'allowNoFastForward', squash: 'allowSquash', rebase: 'allowRebase' } as const satisfies Record<MergeMethod, string>;
const mergeTypeSettings = [...Object.values(settingOf), 'allowRebaseMerge'];
const checkStateOf: Record<string, CheckState> = { approved: 'passed', rejected: 'failed', broken: 'failed', queued: 'pending', running: 'pending', notApplicable: 'skipped' };
// The host completes a pull request a moment after it takes the merge.
const completionReads = 10;
const completionWaitMs = 1000;

export const azureDevOps: GitHostModule = {
  id: 'azure-devops',
  displayName: 'Azure DevOps',
  cli: 'az',
  install: {
    win32: 'winget install --exact --id Microsoft.AzureCLI',
    darwin: 'brew update && brew install azure-cli',
    linux: "curl -fsSL 'https://azurecliprod.blob.core.windows.net/$root/deb_install.sh' | sudo bash",
  },
  signIn: ['login'],
  // On Windows `az` is only `az.cmd`, which needs a shell; it runs the Python beside its folder.
  // `-X utf8` keeps the text that is not ASCII, which `-I` would read and print as cp1252.
  start(find) {
    if (process.platform !== 'win32') {
      const program = find('az');
      return program === undefined ? undefined : { program, args: [] };
    }
    const script = find('az.cmd');
    const python = script === undefined ? undefined : find(join(dirname(dirname(script)), 'python.exe'));
    return python === undefined ? undefined : { program: python, args: ['-X', 'utf8', '-IBm', 'azure.cli'] };
  },
  // `az --version` asks the network for a newer version; `az version` does not.
  versionArgs: ['version', '--query', '"azure-cli"', '--output=tsv'],
  env: {
    AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no',
    AZURE_CORE_ONLY_SHOW_ERRORS: 'true',
    AZURE_CORE_NO_COLOR: 'true',
    AZURE_CORE_DISABLE_CONFIRM_PROMPT: 'true',
    AZURE_CORE_SURVEY_MESSAGE: 'false',
    AZURE_CORE_COLLECT_TELEMETRY: 'false',
    AZURE_CORE_OUTPUT: 'json',
  },
  asksOutward: true,
  claims,
  async check(context) {
    const extension = await context.run(['extension', 'show'], ['--name=azure-devops', '--output=json']);
    if (extension.kind === 'missing') {
      return { state: 'missing', hint: 'Primum could not find az, the Azure CLI. Install it from https://learn.microsoft.com/cli/azure/install-azure-cli, then run this again.' };
    }
    if (extension.kind === 'failed') {
      return {
        state: 'missing',
        hint: 'The Azure CLI has no azure-devops extension. Run `az extension add --name azure-devops`, then run this again.',
        command: 'az extension add --name azure-devops',
      };
    }
    const repo = repoOf(context);
    const shown = await context.run(['repos', 'show'], [...orgArgs(repo), option('project', repo.project), option('repository', repo.name)]);
    if (shown.kind === 'failed' && /\blogin\b|authenticat/i.test(shown.stderr)) {
      return { state: 'signed-out', hint: 'az is not signed in to Azure DevOps. Run `az login`, then run this again.' };
    }
    return { state: 'ready' };
  },
  async pullRequest(context, branch) {
    const repo = repoOf(context);
    const listed = list(parseJson(await must(context, ['repos', 'pr', 'list'], [...repoArgs(repo), option('source-branch', branch), '--status=all', '--top=20'])));
    const own = listed.map(record).filter((item) => item['forkSource'] === undefined || item['forkSource'] === null);
    const newest = own.map((item) => ({ item, created: time(item['creationDate']) })).sort((a, b) => b.created.localeCompare(a.created))[0]?.item;
    const found = own.find((item) => item['status'] === 'active') ?? newest;
    if (found === undefined) return null;
    const shown = await show(context, repo, id(found['pullRequestId']));
    const base = { number: shown.number, url: shown.url, title: shown.title, body: shown.body, draft: shown.draft, headCommit: shown.headCommit ?? '', approvals: shown.approvals };
    if (shown.status !== 'active') {
      if (shown.closedAt === null) throw drift();
      return { ...base, checks: [], state: shown.status === 'completed' ? 'merged' : 'closed', endedAt: shown.closedAt };
    }
    const [evaluations, configurations] = await Promise.all([
      must(context, ['repos', 'pr', 'policy', 'list'], [option('id', String(shown.number)), ...orgArgs(repo)]),
      must(context, ['devops', 'invoke'], [
        option('org', orgUrl(repo)), '--area=git', '--resource=policyConfigurations',
        '--route-parameters', `project=${shown.projectId}`,
        '--query-parameters', `repositoryId=${shown.repoId}`, `refName=${shown.baseRef}`, `policyType=${mergeTypePolicy}`,
        '--http-method=GET', '--api-version=7.1', '--output=json',
      ]),
    ]);
    const policies = list(parseJson(evaluations)).map(parseEvaluation).filter((policy) => policy !== null);
    const methods = allowedMethods(parseJson(configurations));
    const checks = policies.map(({ name, state }) => ({ name, state }));
    return { ...base, checks, state: 'open', methods, blocked: blockedBy(shown, policies, methods) };
  },
  async create(context, { branch, base, title, body, draft }) {
    const repo = repoOf(context);
    const description = body ?? '';
    tooLong(description);
    const args = [
      ...repoArgs(repo), option('source-branch', branch), option('target-branch', base), option('title', title),
      ...(description === '' ? [] : ['--description=@-']), `--draft=${draft}`,
    ];
    await must(context, ['repos', 'pr', 'create'], args, description);
  },
  async update(context, pullRequest, { title, body, draft }) {
    const repo = repoOf(context);
    if (body !== null) tooLong(body);
    const args = [
      option('id', String(pullRequest.number)), ...orgArgs(repo), option('title', title),
      ...(body === null ? [] : ['--description=@-']), ...(draft === pullRequest.draft ? [] : [`--draft=${draft}`]),
    ];
    await must(context, ['repos', 'pr', 'update'], args, body ?? undefined);
  },
  // Through the REST call: `az repos pr update` can neither rebase nor name the head commit.
  async merge(context, pullRequest, method) {
    const repo = repoOf(context);
    const { number } = pullRequest;
    const { projectId, repoId } = await show(context, repo, number);
    const folder = mkdtempSync(join(tmpdir(), 'primum-az-'));
    const file = join(folder, 'merge.json');
    try {
      writeFileSync(file, JSON.stringify(mergeBody(pullRequest.headCommit, method)));
      await must(context, ['devops', 'invoke'], [
        option('org', orgUrl(repo)), '--area=git', '--resource=pullRequests',
        '--route-parameters', `project=${projectId}`, `repositoryId=${repoId}`, `pullRequestId=${number}`,
        '--http-method=PATCH', option('in-file', file), '--api-version=7.1', '--output=json',
      ]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    for (let read = 1; read <= completionReads; read += 1) {
      const now = await show(context, repo, number);
      if (now.status === 'completed') return;
      if (now.status !== 'active') throw new HostFailure(`The pull request #${number} is ${now.status} on Azure DevOps, so it did not merge.`);
      if (now.mergeStatus === 'conflicts' || now.mergeStatus === 'rejectedByPolicy' || now.mergeStatus === 'failure') {
        throw new HostFailure(`Azure DevOps did not merge the pull request #${number}: ${now.mergeFailure ?? `its merge status is ${now.mergeStatus}`}`);
      }
      if (read < completionReads) await sleep(completionWaitMs);
    }
  },
};

// Never `bypassPolicy: true`, never `deleteSourceBranch: true`; the host refuses the merge
// when the head moved since Primum read it.
function mergeBody(headCommit: string, method: MergeMethod): unknown {
  return {
    status: 'completed',
    lastMergeSourceCommit: { commitId: headCommit },
    completionOptions: { mergeStrategy: strategyOf[method], deleteSourceBranch: false, bypassPolicy: false },
  };
}

type Repo = { org: string; project: string; name: string };

const orgName = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

// The forms the azure-devops extension reads: https on dev.azure.com and on
// <org>.visualstudio.com (with or without a collection), and their ssh forms.
function claims(remoteUrl: string): string | null {
  const scp = /^(?:git@ssh\.dev\.azure\.com|([^@/:]+)@vs-ssh\.visualstudio\.com):v3\/([^/]+)\/([^/]+)\/([^/]+?)\/?$/i.exec(remoteUrl);
  if (scp) return scp[1] !== undefined && scp[1].toLowerCase() !== scp[2]?.toLowerCase() ? null : named(scp[2], scp[3], scp[4]);
  let url: URL;
  try {
    url = new URL(remoteUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (url.protocol === 'ssh:') {
    const [v3, org, project, repo, ...extra] = parts;
    if (v3 !== 'v3' || extra.length > 0 || !['ssh.dev.azure.com', 'vs-ssh.visualstudio.com'].includes(host)) return null;
    return named(org, project, repo);
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.search !== '' || url.hash !== '') return null;
  if (host === hostname) {
    const [org, project, git, repo, ...extra] = parts;
    return git === '_git' && extra.length === 0 ? named(org, project, repo) : null;
  }
  const org = /^([^.]+)\.visualstudio\.com$/.exec(host)?.[1];
  const [repo, git, project, ...collection] = parts.reverse();
  return org !== undefined && git === '_git' && collection.length <= 1 ? named(org, project, repo) : null;
}

// The repo as `dev.azure.com/<org>/<project>/<repo>`: Azure DevOps keeps `/` out of every name.
function named(org: string | undefined, project: string | undefined, repo: string | undefined): string | null {
  const names = [org, project, repo].map((part) => {
    if (part === undefined) return null;
    try {
      return decodeURIComponent(part);
    } catch {
      return null;
    }
  });
  const [orgText, projectText, repoText] = names;
  if (!orgText || !projectText || !repoText || !orgName.test(orgText)) return null;
  if ([projectText, repoText].some((text) => /[\u0000-\u001f\u007f/\\]/.test(text))) return null;
  return `${hostname}/${orgText}/${projectText}/${repoText}`;
}

function repoOf({ repo }: HostContext): Repo {
  const [, org, project, name] = repo.split('/');
  if (org === undefined || project === undefined || name === undefined) throw new HostFailure('Primum lost the name of the Azure DevOps repo.');
  return { org, project, name };
}

function orgUrl(repo: Repo): string {
  return `https://${hostname}/${repo.org}`;
}

// Azure CLI reads an argument value that starts with @ as a file (and `@-` as stdin), so no
// value that comes from the user or the host may start with one.
function option(name: string, value: string): string {
  if (value.startsWith('@')) {
    throw new HostFailure(`The Azure CLI reads a --${name} that starts with @ as the name of a file, so Primum does not pass it. Change it so that it starts with another character.`);
  }
  return `--${name}=${value}`;
}

function orgArgs(repo: Repo): string[] {
  return [option('org', orgUrl(repo)), '--detect=false', '--output=json'];
}

function repoArgs(repo: Repo): string[] {
  return [...orgArgs(repo), option('project', repo.project), option('repository', repo.name)];
}

function tooLong(description: string): void {
  if (description.length > descriptionMost) {
    throw new HostFailure(`Azure DevOps takes a description of at most ${descriptionMost} letters; this one has ${description.length}.`);
  }
}

function guid(value: unknown): string {
  const found = text(value);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(found)) throw drift();
  return found;
}

// The CLI prints Python's `isoformat()`; the REST API prints the `Z` form. Both parse.
function time(value: unknown): string {
  const at = Date.parse(text(value));
  if (Number.isNaN(at)) throw drift();
  return new Date(at).toISOString();
}

type Shown = {
  number: number;
  url: string;
  title: string;
  body: string;
  draft: boolean;
  status: 'active' | 'completed' | 'abandoned';
  headCommit: string | null;
  baseRef: string;
  approvals: string[];
  mergeStatus: string;
  mergeFailure: string | null;
  closedAt: string | null;
  projectId: string;
  repoId: string;
};

// `pr list` cuts the description to 400 letters, so each pull request is read with `pr show`.
async function show(context: HostContext, repo: Repo, number: number): Promise<Shown> {
  const item = record(parseJson(await must(context, ['repos', 'pr', 'show'], [option('id', String(number)), ...orgArgs(repo)])));
  const { status } = item;
  if (status !== 'active' && status !== 'completed' && status !== 'abandoned') throw drift();
  const repository = record(item['repository']);
  const project = record(repository['project']);
  const head = item['lastMergeSourceCommit'];
  const { description, mergeFailureMessage, closedDate } = item;
  const pullRequestId = id(item['pullRequestId']);
  return {
    number: pullRequestId,
    url: `${orgUrl(repo)}/${encodeURIComponent(text(project['name']))}/_git/${encodeURIComponent(text(repository['name']))}/pullrequest/${pullRequestId}`,
    title: text(item['title']),
    body: description === undefined || description === null ? '' : text(description),
    draft: item['isDraft'] === true,
    status,
    headCommit: head === undefined || head === null ? null : text(record(head)['commitId']),
    baseRef: text(item['targetRefName']),
    approvals: list(item['reviewers']).map(record).filter((reviewer) => reviewer['vote'] === 10 || reviewer['vote'] === 5).map(reviewerName),
    mergeStatus: typeof item['mergeStatus'] === 'string' ? item['mergeStatus'] : 'notSet',
    mergeFailure: typeof mergeFailureMessage === 'string' && mergeFailureMessage !== '' ? mergeFailureMessage : null,
    closedAt: closedDate === undefined || closedDate === null ? null : time(closedDate),
    projectId: guid(project['id']),
    repoId: guid(repository['id']),
  };
}

function reviewerName(reviewer: Json): string {
  const { uniqueName, displayName } = reviewer;
  if (typeof uniqueName === 'string' && uniqueName !== '') return uniqueName;
  return typeof displayName === 'string' && displayName !== '' ? displayName : 'unknown';
}

type Policy = Check & { blocking: boolean };

// A policy evaluation as a check; null for a policy that is off and for the merge type
// policy, which gives the methods and not a check.
function parseEvaluation(value: unknown): Policy | null {
  const item = record(value);
  const configuration = record(item['configuration']);
  const type = record(configuration['type']);
  if (configuration['isEnabled'] !== true || configuration['isDeleted'] === true || type['id'] === mergeTypePolicy) return null;
  const state = checkStateOf[text(item['status'])];
  if (state === undefined) throw drift();
  const settings = isRecord(configuration['settings']) ? configuration['settings'] : {};
  const label = [settings['displayName'], settings['statusName'], type['displayName']].find((one) => typeof one === 'string' && one !== '');
  return { name: text(label), state, blocking: configuration['isBlocking'] === true };
}

// With no merge type policy the host allows every method. A policy with only the old
// `useSquashMerge` key allows squash when it is true and merge when it is not.
function allowedMethods(answer: unknown): MergeMethod[] {
  let methods: MergeMethod[] = [...mergeMethods];
  for (const configuration of list(record(answer)['value']).map(record)) {
    if (configuration['isEnabled'] !== true || configuration['isDeleted'] === true) continue;
    const settings = record(configuration['settings']);
    const allowed: MergeMethod[] = mergeTypeSettings.some((key) => key in settings)
      ? mergeMethods.filter((method) => settings[settingOf[method]] === true)
      : [settings['useSquashMerge'] === true ? 'squash' : 'merge'];
    methods = methods.filter((method) => allowed.includes(method));
  }
  return methods;
}

// Primum checks the policies itself: for a user who may bypass them, the host completes a
// pull request over a failed policy even with `bypassPolicy: false`.
function blockedBy(shown: Shown, policies: readonly Policy[], methods: readonly MergeMethod[]): string | null {
  const base = shown.baseRef.replace(/^refs\/heads\//, '');
  const failed = policies.find((policy) => policy.blocking && policy.state === 'failed');
  const pending = policies.find((policy) => policy.blocking && policy.state === 'pending');
  if (shown.draft) return 'It is a draft. Mark it ready for review first.';
  if (shown.mergeStatus === 'conflicts') return `It has conflicts with ${base}. Merge ${base} in or rebase, then push.`;
  if (shown.headCommit === null) return 'Azure DevOps has not read its head commit yet. Look again in a moment.';
  if (methods.length === 0) return `The merge type policy of ${base} allows no merge method that Primum offers.`;
  if (failed) return `The policy ${failed.name} is not met.`;
  if (pending) return `The policy ${pending.name} has not finished.`;
  switch (shown.mergeStatus) {
    case 'succeeded':
    case 'notSet':
      return null;
    case 'queued':
      return 'Azure DevOps is still checking whether it can merge. Look again in a moment.';
    case 'rejectedByPolicy':
      return `The policies of ${base} stop the merge. Open the pull request in the browser to see why.`;
    case 'failure':
      return `Azure DevOps could not merge it on the last try.${shown.mergeFailure === null ? '' : ` ${shown.mergeFailure}`}`;
    default:
      return `Azure DevOps gives the merge status ${shown.mergeStatus}, which Primum does not know, so it does not merge.`;
  }
}

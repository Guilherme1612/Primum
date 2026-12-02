import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  fakeAzCallsFile, fakeAzIds, fakeAzInFilesFile, readFakeAzState, writeFakeAzState, type FakeAzPullRequest, type FakeAzState,
} from './fake-state.ts';

// On Windows the module starts Python as `az.cmd` does, with `-X utf8` added.
const pythonStart = ['-X', 'utf8', '-IBm', 'azure.cli'];
const mergeTypePolicy = 'fa4e907d-c16b-4a4c-9dfa-4916e5d171ab';
const settingOf: Record<string, string> = { noFastForward: 'allowNoFastForward', squash: 'allowSquash', rebase: 'allowRebase', rebaseMerge: 'allowRebaseMerge' };

const [folder = '', ...given] = process.argv.slice(2);
const started = process.platform !== 'win32' || pythonStart.every((word, index) => given[index] === word);
const raw = process.platform === 'win32' && started ? given.slice(pythonStart.length) : given;
appendFileSync(join(folder, fakeAzCallsFile), `${JSON.stringify(raw)}\n`);
let stdin: string | undefined;
const args = raw.map(expand);
const words = args.slice(0, Math.max(0, args.findIndex((arg) => arg.startsWith('-')))).join(' ') || args.join(' ');
let state = readFakeAzState(folder);
process.exitCode = answer();

function answer(): number {
  if (!started) return fail(`fake az: not started as python ${pythonStart.join(' ')}`, 125);
  if (process.env['AZURE_EXTENSION_USE_DYNAMIC_INSTALL'] !== 'no') return fail('fake az: AZURE_EXTENSION_USE_DYNAMIC_INSTALL is not no, so the real az could install an extension.');
  const failing = state.fail;
  if (failing !== null && words === failing.sub) {
    save({ ...state, fail: failing.passesFirst === 0 ? null : { ...failing, passesFirst: failing.passesFirst - 1 } });
    if (failing.passesFirst === 0) return fail(failing.stderr);
  }
  if (state.odd !== null && words === state.odd.sub) return say(state.odd.stdout);
  if (words === 'version') return say(JSON.stringify({ 'azure-cli': '2.92.0', 'azure-cli-core': '2.92.0', extensions: state.extension ? { 'azure-devops': '1.0.13' } : {} }));
  if (words === 'extension show') {
    // The words and exit code of Azure CLI 2.92.0, seen on this machine.
    if (!state.extension) return fail('ERROR: The extension azure-devops is not installed. Please install the extension via `az extension add -n azure-devops`.');
    return say(JSON.stringify({ name: 'azure-devops', version: '1.0.13', extensionType: 'whl' }));
  }
  const [group] = words.split(' ');
  if (!state.extension && (group === 'repos' || group === 'devops')) return fail(`ERROR: '${group}' is misspelled or not recognized by the system.`, 2);
  if (!state.signedIn) {
    return fail(
      'ERROR: Before you can run Azure DevOps commands, you need to run the login command(az login if using AAD/MSA identity else az devops login if using PAT token) to setup credentials.  Please see https://aka.ms/azure-devops-cli-auth for more information.',
    );
  }
  if (option('--org') !== `https://dev.azure.com/${state.org}`) return fail(`ERROR: fake az: unknown --org ${option('--org') ?? ''}`);
  switch (words) {
    case 'repos show':
      return ownRepo() ? say(JSON.stringify(repository())) : fail('ERROR: TF401019: The Git repository does not exist.');
    case 'repos pr list':
      return list();
    case 'repos pr show':
      return show();
    case 'repos pr create':
      return create();
    case 'repos pr update':
      return update();
    case 'repos pr policy list':
      return policies();
    case 'devops invoke':
      return invoke();
    default:
      return fail(`ERROR: '${words}' is misspelled or not recognized by the system.`, 2);
  }
}

// Azure CLI reads `@file` as the file and `@-` as stdin, in every argument, after its first `=`.
function expand(arg: string): string {
  const at = arg.indexOf('=');
  return at === -1 ? load(arg) : arg.slice(0, at + 1) + load(arg.slice(at + 1));
}

function load(value: string): string {
  if (!value.startsWith('@') || value.length === 1) return value;
  const path = value.slice(1);
  if (path === '-') return (stdin ??= readFileSync(0, 'utf8')).replace(/[\r\n]+$/, '');
  try {
    return readFileSync(path.replace(/^~/, homedir()), 'utf8').replace(/[\r\n]+$/, '');
  } catch {
    return value;
  }
}

function list(): number {
  if (!ownRepo()) return fail('ERROR: TF401019: The Git repository does not exist.');
  if (option('--status') !== 'all') return fail('fake az: Primum lists only --status=all.');
  const branch = option('--source-branch');
  const found = state.pullRequests.filter((pr) => pr.branch === branch);
  return say(JSON.stringify(found.map((pr) => ({ ...json(pr), description: pr.description.slice(0, 400) }))));
}

function show(): number {
  const pr = numbered();
  return pr ? say(JSON.stringify(json(pr))) : fail(`ERROR: TF401180: The requested pull request was not found.`);
}

function create(): number {
  if (!ownRepo()) return fail('ERROR: TF401019: The Git repository does not exist.');
  const branch = option('--source-branch') ?? '';
  const base = option('--target-branch') ?? '';
  const title = option('--title');
  if (title === undefined) return fail('fake az: Primum always passes a --title.');
  if (tipOnRemote(branch) === null) return fail(`ERROR: TF401398: The pull request cannot be activated because the source and/or the target branch no longer exists.`);
  if (state.pullRequests.some((pr) => pr.branch === branch && pr.base === base && pr.status === 'active')) {
    return fail('ERROR: TF401179: An active pull request for the source and target branch already exists.');
  }
  const pr: FakeAzPullRequest = {
    pullRequestId: state.pullRequests.reduce((most, one) => Math.max(most, one.pullRequestId), 0) + 1,
    branch,
    base,
    title,
    description: option('--description') ?? '',
    isDraft: option('--draft') === 'true',
    status: 'active',
    mergeStatus: 'succeeded',
    lastMergeSourceCommit: null,
    creationDate: pythonTime(),
    closedDate: null,
    reviewers: [],
    policies: [],
  };
  save({ ...state, pullRequests: [...state.pullRequests, pr] });
  return say(JSON.stringify(json(pr)));
}

function update(): number {
  const pr = numbered();
  if (!pr) return fail('ERROR: TF401180: The requested pull request was not found.');
  const description = option('--description');
  const draft = option('--draft');
  change(pr.pullRequestId, {
    title: option('--title') ?? pr.title,
    description: description ?? pr.description,
    isDraft: draft === undefined ? pr.isDraft : draft === 'true',
  });
  return say(JSON.stringify(json({ ...pr, title: option('--title') ?? pr.title })));
}

function policies(): number {
  const pr = numbered();
  if (!pr) return fail('ERROR: TF401180: The requested pull request was not found.');
  return say(
    JSON.stringify(
      pr.policies.map((policy, index) => ({
        evaluationId: `e${index}`,
        artifactId: `vstfs:///CodeReview/CodeReviewId/${fakeAzIds.project}/${pr.pullRequestId}`,
        status: policy.status,
        configuration: {
          id: index + 1,
          isEnabled: true,
          isBlocking: policy.blocking,
          isDeleted: false,
          type: { id: 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd', displayName: policy.name },
          settings: {},
        },
      })),
    ),
  );
}

function invoke(): number {
  if (option('--api-version') !== '7.1') return fail('fake az: Primum calls invoke with --api-version=7.1.');
  const route = pairs('--route-parameters');
  if (route['project'] !== fakeAzIds.project) return fail('ERROR: fake az: unknown project id.');
  const resource = `${option('--area') ?? ''}/${option('--resource') ?? ''}`;
  if (resource === 'git/policyConfigurations' && option('--http-method') === 'GET') {
    const query = pairs('--query-parameters');
    if (query['repositoryId'] !== fakeAzIds.repo || query['policyType'] !== mergeTypePolicy || !query['refName']?.startsWith('refs/heads/')) {
      return fail('fake az: unexpected policy configuration query.');
    }
    const value = state.mergeType === null ? [] : [{ id: 7, isEnabled: true, isBlocking: true, isDeleted: false, type: { id: mergeTypePolicy, displayName: 'Require a merge strategy' }, settings: state.mergeType }];
    return say(JSON.stringify({ count: value.length, value, continuation_token: null }));
  }
  if (resource === 'git/pullRequests' && option('--http-method') === 'PATCH') return complete(route);
  return fail(`ERROR: fake az: no resource ${resource}.`);
}

function complete(route: Record<string, string>): number {
  const file = option('--in-file');
  if (file === undefined) return fail('fake az: the PATCH needs --in-file.');
  const body: unknown = JSON.parse(readFileSync(file, 'utf8'));
  appendFileSync(join(folder, fakeAzInFilesFile), `${JSON.stringify(body)}\n`);
  if (route['repositoryId'] !== fakeAzIds.repo) return fail('ERROR: TF401019: The Git repository does not exist.');
  const pr = state.pullRequests.find((one) => String(one.pullRequestId) === route['pullRequestId']);
  if (!pr || pr.status !== 'active') return fail('ERROR: TF401181: The pull request cannot be edited due to its state.');
  if (typeof body !== 'object' || body === null || !('status' in body) || body.status !== 'completed') return fail('fake az: the PATCH must complete.');
  const options = 'completionOptions' in body && typeof body.completionOptions === 'object' && body.completionOptions !== null ? body.completionOptions : {};
  const strategy = 'mergeStrategy' in options && typeof options.mergeStrategy === 'string' ? options.mergeStrategy : 'noFastForward';
  const setting = settingOf[strategy];
  if (setting === undefined || (state.mergeType !== null && state.mergeType[setting] !== true)) {
    return fail(`ERROR: The merge strategy ${strategy} is not allowed by the branch policy.`);
  }
  const head = headOf(pr);
  const given = 'lastMergeSourceCommit' in body && typeof body.lastMergeSourceCommit === 'object' && body.lastMergeSourceCommit !== null && 'commitId' in body.lastMergeSourceCommit ? body.lastMergeSourceCommit.commitId : undefined;
  if (given !== head) return fail('ERROR: TF401192: The source branch has changed since the pull request was read.');
  // A user who may bypass policies completes over a failed one, so the fake does too.
  change(pr.pullRequestId, { status: 'completed', mergeStatus: 'succeeded', lastMergeSourceCommit: head, closedDate: pythonTime() });
  return say(JSON.stringify({ ...json(pr), status: 'active', mergeStatus: 'queued', completionQueueTime: pythonTime(), continuation_token: null }));
}

function json(pr: FakeAzPullRequest): Record<string, unknown> {
  const head = headOf(pr);
  return {
    pullRequestId: pr.pullRequestId,
    codeReviewId: pr.pullRequestId,
    title: pr.title,
    description: pr.description === '' ? null : pr.description,
    isDraft: pr.isDraft,
    status: pr.status,
    mergeStatus: pr.mergeStatus,
    sourceRefName: `refs/heads/${pr.branch}`,
    targetRefName: `refs/heads/${pr.base}`,
    lastMergeSourceCommit: head === null ? null : { commitId: head, url: 'https://dev.azure.com/commit' },
    creationDate: pr.creationDate,
    closedDate: pr.closedDate,
    reviewers: pr.reviewers.map(({ uniqueName, vote }) => ({ uniqueName, displayName: uniqueName, vote, isRequired: false })),
    repository: repository(),
    url: `https://dev.azure.com/${state.org}/${fakeAzIds.project}/_apis/git/repositories/${fakeAzIds.repo}/pullRequests/${pr.pullRequestId}`,
  };
}

function repository(): Record<string, unknown> {
  return { id: fakeAzIds.repo, name: state.repo, project: { id: fakeAzIds.project, name: state.project, state: 'wellFormed' } };
}

function ownRepo(): boolean {
  return option('--project') === state.project && option('--repository') === state.repo && option('--detect') === 'false';
}

function option(name: string): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === name) return args[index + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

// The `key=value` words after an option, up to the next option.
function pairs(name: string): Record<string, string> {
  const start = args.indexOf(name);
  if (start === -1) return {};
  const end = args.findIndex((arg, index) => index > start && arg.startsWith('--'));
  const found: Record<string, string> = {};
  for (const pair of args.slice(start + 1, end === -1 ? undefined : end)) {
    const at = pair.indexOf('=');
    if (at > 0) found[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return found;
}

function numbered(): FakeAzPullRequest | undefined {
  return state.pullRequests.find((pr) => String(pr.pullRequestId) === option('--id'));
}

function change(id: number, fields: Partial<FakeAzPullRequest>): void {
  save({ ...state, pullRequests: state.pullRequests.map((pr) => (pr.pullRequestId === id ? { ...pr, ...fields } : pr)) });
}

function save(next: FakeAzState): void {
  state = next;
  writeFakeAzState(folder, next);
}

function headOf(pr: FakeAzPullRequest): string | null {
  return pr.lastMergeSourceCommit ?? tipOnRemote(pr.branch);
}

function tipOnRemote(branch: string): string | null {
  if (state.remote === null || branch === '') return null;
  try {
    return execFileSync('git', ['--git-dir', state.remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return null;
  }
}

// Python's `isoformat()`, as the CLI prints a date.
function pythonTime(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

function say(text: string): number {
  process.stdout.write(`${text}\n`);
  return 0;
}

function fail(text: string, code = 1): number {
  process.stderr.write(`${text}\n`);
  return code;
}

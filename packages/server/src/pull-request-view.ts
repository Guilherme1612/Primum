import { isMergeMethod, type Check, type MergeMethod, type PullRequest } from './git-host-module.ts';

export type { Check, CheckState, MergeMethod, OpenPullRequest, PullRequest } from './git-host-module.ts';

export type PullRequestView = {
  threadId: number;
  host: string;
  branch: string;
  base: string;
  pullRequest: PullRequest | null;
  defaultMethod: MergeMethod | null;
};

export const bodyMost = 60_000;

const isText = (value: unknown): value is string => typeof value === 'string';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function texts(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(isText) ? value : undefined;
}

function parseCheck(value: unknown): Check | undefined {
  if (!isRecord(value)) return undefined;
  const { name, state } = value;
  if (!isText(name) || (state !== 'passed' && state !== 'failed' && state !== 'pending' && state !== 'skipped')) return undefined;
  return { name, state };
}

function parsePullRequest(value: unknown): PullRequest | undefined {
  if (!isRecord(value)) return undefined;
  const { number, url, title, body, draft, headCommit, approvals, checks, state } = value;
  const approvalList = texts(approvals);
  const checkList = Array.isArray(checks) ? checks.map(parseCheck) : undefined;
  if (!isCount(number) || !isText(url) || !isText(title) || !isText(body) || typeof draft !== 'boolean' || !isText(headCommit)) return undefined;
  if (!approvalList || !checkList) return undefined;
  const checked = checkList.filter((check) => check !== undefined);
  if (checked.length !== checkList.length) return undefined;
  const base = { number, url, title, body, draft, headCommit, approvals: approvalList, checks: checked };
  if (state === 'merged' || state === 'closed') return isText(value['endedAt']) ? { ...base, state, endedAt: value['endedAt'] } : undefined;
  if (state !== 'open') return undefined;
  const { methods, blocked } = value;
  const methodList = Array.isArray(methods) ? methods.filter(isMergeMethod) : undefined;
  if (!methodList || !Array.isArray(methods) || methodList.length !== methods.length || !(blocked === null || isText(blocked))) return undefined;
  return { ...base, state, methods: methodList, blocked };
}

export function parsePullRequestView(value: unknown): PullRequestView | undefined {
  if (!isRecord(value)) return undefined;
  const { threadId, host, branch, base, pullRequest, defaultMethod } = value;
  if (!isCount(threadId) || !isText(host) || !isText(branch) || !isText(base)) return undefined;
  if (!(defaultMethod === null || isMergeMethod(defaultMethod))) return undefined;
  if (pullRequest === null) return { threadId, host, branch, base, pullRequest, defaultMethod };
  const parsed = parsePullRequest(pullRequest);
  return parsed ? { threadId, host, branch, base, pullRequest: parsed, defaultMethod } : undefined;
}

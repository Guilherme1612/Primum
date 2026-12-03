// ADR 0007.

import type { InstallCommands } from './agent-module.ts';

export const mergeMethods = ['merge', 'squash', 'rebase'] as const;

export type MergeMethod = (typeof mergeMethods)[number];

export function isMergeMethod(value: unknown): value is MergeMethod {
  return mergeMethods.some((method) => method === value);
}

export type CheckState = 'passed' | 'failed' | 'pending' | 'skipped';

export type Check = { name: string; state: CheckState };

type PullRequestBase = {
  number: number;
  url: string;
  title: string;
  body: string;
  draft: boolean;
  headCommit: string;
  // The logins whose latest review approves it.
  approvals: string[];
  checks: Check[];
};

// `methods`: the merge methods the host allows for it now, in the order the host lists them.
// `blocked`: why the host's rules stop a merge, in plain words; null when they let it merge.
export type OpenPullRequest = PullRequestBase & { state: 'open'; methods: MergeMethod[]; blocked: string | null };

// `endedAt`: when the host merged or closed it, as an ISO time.
export type PullRequest = OpenPullRequest | (PullRequestBase & { state: 'merged' | 'closed'; endedAt: string });

export type HostResult = { kind: 'ok'; stdout: string } | { kind: 'failed'; exit: number | null; stderr: string } | { kind: 'missing' };

// Starts the module's own CLI in the Thread worktree (in the Main checkout once that folder
// is gone) with no shell. `words` are the sub-command (`pr create`), which is all the log
// keeps; `args` follow them. `input` goes to stdin, so a long text never meets the limit
// of a command line.
export type HostRun = (words: readonly [string, ...string[]], args?: readonly string[], input?: string) => Promise<HostResult>;

// `repo`: what `claims` gave for the Project's remote.
export type HostContext = { run: HostRun; repo: string };

// `command`: a command that adds the part that is missing, which the Tool check shows with a
// Copy button.
export type HostCheck = { state: 'ready' } | { state: 'missing'; hint: string; command?: string } | { state: 'signed-out'; hint: string };

export type NewPullRequest = { branch: string; base: string; title: string; body: string | null; draft: boolean };

// `body: null` keeps the body the pull request has.
export type PullRequestChange = { title: string; body: string | null; draft: boolean };

// What a module throws when its CLI fails or answers in a shape it does not know. The
// message says what went wrong in plain words; the core shows it without its control characters.
export class HostFailure extends Error {}

// `find` gives the full path of a file on the PATH, or of a full path that is a file.
export type FindProgram = (file: string) => string | undefined;

// A program the core starts with no shell, and the arguments that go before the sub-command.
export type HostStart = { program: string; args: readonly string[] };

export type GitHostModule = {
  id: string;
  displayName: string;
  // The program name the user knows, for messages. It is also the tool's id in the Tool
  // check and in `primum sign-in <tool>`, so it matches /^[a-z0-9-]{1,40}$/.
  cli: string;
  install: InstallCommands;
  // The arguments after the start arguments that run the CLI's own sign-in in a terminal.
  signIn: readonly string[];
  // How to start the CLI with no shell; undefined when it is not installed.
  start(find: FindProgram): HostStart | undefined;
  // The arguments that make the CLI print its version on the first line, with no network call.
  versionArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  // Whether a new Project whose remote this module claims asks before Outward steps.
  asksOutward: boolean;
  // The module's own name for the repo behind a remote URL, or null when the URL is not its host's.
  claims(remoteUrl: string): string | null;
  check(context: HostContext): Promise<HostCheck>;
  // The open pull request of the branch, else its latest one; null when it has none.
  pullRequest(context: HostContext, branch: string): Promise<PullRequest | null>;
  create(context: HostContext, request: NewPullRequest): Promise<void>;
  update(context: HostContext, pullRequest: OpenPullRequest, change: PullRequestChange): Promise<void>;
  // Merges only while the head is still `headCommit`. It never bypasses a rule and never
  // deletes the remote branch.
  merge(context: HostContext, pullRequest: OpenPullRequest, method: MergeMethod): Promise<void>;
};

import type { ChatPage, SlashList } from '@primum/server/chat';
import type { Confirm } from '@primum/server/git-rules';
import type { GitView } from '@primum/server/git-view';
import type { PullRequestView } from '@primum/server/pull-request-view';
import type { Snapshot } from '@primum/server/snapshot';

// The reply of `POST /cli`: what `primum` would print, and its exit code. `undo`: the
// local step the Undo toast takes back. `confirm`: the step asks first; the window shows
// the Dialog, then runs the same Command again with `--yes`.
export type CliReply = { stdout: string; stderr: string; exitCode: number; undo?: number; confirm?: Confirm };

// What a Terminal view gets from the main process. `reset` comes before each
// connection: the next `output` holds the saved output again.
export type TerminalEvent =
  | { kind: 'reset' }
  | { kind: 'output'; data: string }
  | { kind: 'exit'; exitCode: number | null }
  | { kind: 'start' };

export type PrimumApi = {
  // Runs the Command that `primum <argv>` runs, logged as a click.
  run(argv: string[]): Promise<CliReply>;
  // Calls back with the latest snapshot now (once there is one) and after each change.
  onSnapshot(callback: (snapshot: Snapshot) => void): () => void;
  // Opens the folder dialog; null when the user cancels.
  pickFolder(): Promise<string | null>;
  // Follows the terminal of one Thread until the returned function is called.
  openTerminal(threadId: number, callback: (event: TerminalEvent) => void): () => void;
  // Keys and size from a Terminal view. They are not Commands.
  terminalInput(threadId: number, data: string): void;
  terminalResize(threadId: number, cols: number, rows: number): void;
  // The Chat view turns of a Thread changed after the version `since`; null when the
  // server cannot answer now.
  chat(threadId: number, since: number): Promise<ChatPage | null>;
  // The Agent's own `/` commands for a Thread, or why there is no list.
  slashCommands(threadId: number): Promise<SlashList | { problem: string }>;
  // The Git page of a Project; `fetch` first fetches from its remote (a read).
  gitView(projectId: number, fetch: boolean): Promise<GitView | { problem: string }>;
  pullRequest(threadId: number): Promise<PullRequestView | { problem: string }>;
  // Opens the pull request of a Thread in the default browser; gives the problem, or null once it opened.
  openPullRequest(threadId: number): Promise<string | null>;
  // Runs `primum stop --all`, then quits; gives the reply when the stop failed.
  stopAllAndQuit(): Promise<CliReply>;
  // Calls back with a Thread to open: the user clicked its desktop notification.
  onOpenThread(callback: (threadId: number) => void): () => void;
};

export const channels = {
  run: 'primum:run',
  snapshot: 'primum:snapshot',
  latestSnapshot: 'primum:latest-snapshot',
  pickFolder: 'primum:pick-folder',
  terminalOpen: 'primum:terminal-open',
  terminalClose: 'primum:terminal-close',
  terminalEvent: 'primum:terminal-event',
  terminalInput: 'primum:terminal-input',
  terminalResize: 'primum:terminal-resize',
  chat: 'primum:chat',
  slashCommands: 'primum:slash-commands',
  gitView: 'primum:git-view',
  pullRequest: 'primum:pull-request',
  openPullRequest: 'primum:open-pull-request',
  stopAllAndQuit: 'primum:stop-all-and-quit',
  openThread: 'primum:open-thread',
} as const;

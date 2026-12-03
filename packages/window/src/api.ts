import type { ChatPage, SlashList } from '@primum/server/chat';
import type { CommandInfo } from '@primum/server/commands-view';
import type { FileList, FileRead, FileSaved, FolderRef, ThreadDiff } from '@primum/server/files-view';
import type { Confirm } from '@primum/server/git-rules';
import type { GitView } from '@primum/server/git-view';
import type { PullRequestView } from '@primum/server/pull-request-view';
import type { Snapshot } from '@primum/server/snapshot';
import type { TerminalRef } from '@primum/server/terminal-protocol';
import type { ToolCheck } from '@primum/server/tool-check-view';

// The id of the installed app: its installer gives it to the Start menu shortcut.
export const appId = 'app.primum';

// The reply of `POST /cli`: what `primum` would print, and its exit code. `undo`: the
// local step the Undo toast takes back. `confirm`: the step asks first; the window shows
// the Dialog, then runs the same Command again with `--yes`. `notice`: a line the window
// shows in a toast.
export type CliReply = { stdout: string; stderr: string; exitCode: number; undo?: number; confirm?: Confirm; notice?: string };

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
  // Follows one terminal (a Thread's Agent, its Thread shell, or a sign-in) until the
  // returned function is called.
  openTerminal(ref: TerminalRef, callback: (event: TerminalEvent) => void): () => void;
  // Keys and size from a Terminal view, a Thread shell or a sign-in terminal. They are not Commands.
  terminalInput(ref: TerminalRef, data: string): void;
  terminalResize(ref: TerminalRef, cols: number, rows: number): void;
  // The command table, for the command palette.
  commands(): Promise<CommandInfo[] | { problem: string }>;
  // The Tool check page: each tool Primum needs, and what Primum changes on this machine.
  toolCheck(): Promise<ToolCheck | { problem: string }>;
  // Puts a text on the clipboard; false when the window does not take it.
  copy(text: string): Promise<boolean>;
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
  // The Files page: the files of a Thread worktree or of a Main checkout, one file, a
  // save (not a Command; the server refuses it in a Main checkout), and a Thread's diff.
  files(where: FolderRef): Promise<FileList | { problem: string }>;
  readFile(where: FolderRef, path: string): Promise<FileRead | { problem: string }>;
  saveFile(where: FolderRef, path: string, text: string, version: string): Promise<FileSaved | { problem: string }>;
  diff(threadId: number): Promise<ThreadDiff | { problem: string }>;
  // Runs `primum stop --all`, then quits; gives the reply when the stop failed.
  stopAllAndQuit(): Promise<CliReply>;
  // Calls back with a Thread to open: the user clicked its desktop notification.
  onOpenThread(callback: (threadId: number) => void): () => void;
  // The page shows the sidebar with the first snapshot: the window logs its start-up time once.
  shown(): void;
  // Writes a Diagnostics bundle to Downloads and shows it in the file manager; gives the
  // problem, or null once it is saved.
  saveDiagnostics(crashDumps: boolean): Promise<string | null>;
  // Opens the logs folder in the file manager; gives the problem, or null.
  openLogsFolder(): Promise<string | null>;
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
  files: 'primum:files',
  readFile: 'primum:read-file',
  saveFile: 'primum:save-file',
  diff: 'primum:diff',
  commands: 'primum:commands',
  toolCheck: 'primum:tool-check',
  copy: 'primum:copy',
  stopAllAndQuit: 'primum:stop-all-and-quit',
  openThread: 'primum:open-thread',
  shown: 'primum:shown',
  saveDiagnostics: 'primum:save-diagnostics',
  openLogsFolder: 'primum:open-logs-folder',
} as const;

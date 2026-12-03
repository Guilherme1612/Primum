import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { ChatPage, SlashList } from '@primum/server/chat';
import type { CommandInfo } from '@primum/server/commands-view';
import type { FileList, FileRead, FileSaved, ThreadDiff } from '@primum/server/files-view';
import type { GitView } from '@primum/server/git-view';
import type { PullRequestView } from '@primum/server/pull-request-view';
import type { Snapshot } from '@primum/server/snapshot';
import type { ToolCheck } from '@primum/server/tool-check-view';
import { channels, type CliReply, type PrimumApi, type TerminalEvent } from './api.ts';

let nextSubscription = 1;

const api: PrimumApi = {
  run: (argv) => ipcRenderer.invoke(channels.run, argv) as Promise<CliReply>,
  pickFolder: () => ipcRenderer.invoke(channels.pickFolder) as Promise<string | null>,
  onSnapshot(callback) {
    const listener = (_event: IpcRendererEvent, snapshot: Snapshot) => callback(snapshot);
    ipcRenderer.on(channels.snapshot, listener);
    void ipcRenderer.invoke(channels.latestSnapshot).then((snapshot: Snapshot | null) => {
      if (snapshot) callback(snapshot);
    });
    return () => {
      ipcRenderer.removeListener(channels.snapshot, listener);
    };
  },
  openTerminal(ref, callback) {
    const subscription = nextSubscription++;
    const listener = (_event: IpcRendererEvent, from: number, terminalEvent: TerminalEvent) => {
      if (from === subscription) callback(terminalEvent);
    };
    ipcRenderer.on(channels.terminalEvent, listener);
    ipcRenderer.send(channels.terminalOpen, subscription, ref);
    return () => {
      ipcRenderer.send(channels.terminalClose, subscription);
      ipcRenderer.removeListener(channels.terminalEvent, listener);
    };
  },
  terminalInput: (ref, data) => ipcRenderer.send(channels.terminalInput, ref, data),
  terminalResize: (ref, cols, rows) => ipcRenderer.send(channels.terminalResize, ref, cols, rows),
  commands: () => ipcRenderer.invoke(channels.commands) as Promise<CommandInfo[] | { problem: string }>,
  toolCheck: () => ipcRenderer.invoke(channels.toolCheck) as Promise<ToolCheck | { problem: string }>,
  copy: (text) => ipcRenderer.invoke(channels.copy, text) as Promise<boolean>,
  chat: (threadId, since) => ipcRenderer.invoke(channels.chat, threadId, since) as Promise<ChatPage | null>,
  slashCommands: (threadId) => ipcRenderer.invoke(channels.slashCommands, threadId) as Promise<SlashList | { problem: string }>,
  gitView: (projectId, fetch) => ipcRenderer.invoke(channels.gitView, projectId, fetch) as Promise<GitView | { problem: string }>,
  pullRequest: (threadId) => ipcRenderer.invoke(channels.pullRequest, threadId) as Promise<PullRequestView | { problem: string }>,
  openPullRequest: (threadId) => ipcRenderer.invoke(channels.openPullRequest, threadId) as Promise<string | null>,
  files: (where) => ipcRenderer.invoke(channels.files, where) as Promise<FileList | { problem: string }>,
  readFile: (where, path) => ipcRenderer.invoke(channels.readFile, where, path) as Promise<FileRead | { problem: string }>,
  saveFile: (where, path, text, version) =>
    ipcRenderer.invoke(channels.saveFile, where, path, text, version) as Promise<FileSaved | { problem: string }>,
  diff: (threadId) => ipcRenderer.invoke(channels.diff, threadId) as Promise<ThreadDiff | { problem: string }>,
  stopAllAndQuit: () => ipcRenderer.invoke(channels.stopAllAndQuit) as Promise<CliReply>,
  onOpenThread(callback) {
    const listener = (_event: IpcRendererEvent, threadId: number) => callback(threadId);
    ipcRenderer.on(channels.openThread, listener);
    return () => {
      ipcRenderer.removeListener(channels.openThread, listener);
    };
  },
  shown: () => ipcRenderer.send(channels.shown),
  saveDiagnostics: (crashDumps) => ipcRenderer.invoke(channels.saveDiagnostics, crashDumps) as Promise<string | null>,
  openLogsFolder: () => ipcRenderer.invoke(channels.openLogsFolder) as Promise<string | null>,
};

contextBridge.exposeInMainWorld('primum', api);

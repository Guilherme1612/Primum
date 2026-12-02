import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { ChatPage, SlashList } from '@primum/server/chat';
import type { GitView } from '@primum/server/git-view';
import type { PullRequestView } from '@primum/server/pull-request-view';
import type { Snapshot } from '@primum/server/snapshot';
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
  openTerminal(threadId, callback) {
    const subscription = nextSubscription++;
    const listener = (_event: IpcRendererEvent, from: number, terminalEvent: TerminalEvent) => {
      if (from === subscription) callback(terminalEvent);
    };
    ipcRenderer.on(channels.terminalEvent, listener);
    ipcRenderer.send(channels.terminalOpen, subscription, threadId);
    return () => {
      ipcRenderer.send(channels.terminalClose, subscription);
      ipcRenderer.removeListener(channels.terminalEvent, listener);
    };
  },
  terminalInput: (threadId, data) => ipcRenderer.send(channels.terminalInput, threadId, data),
  terminalResize: (threadId, cols, rows) => ipcRenderer.send(channels.terminalResize, threadId, cols, rows),
  chat: (threadId, since) => ipcRenderer.invoke(channels.chat, threadId, since) as Promise<ChatPage | null>,
  slashCommands: (threadId) => ipcRenderer.invoke(channels.slashCommands, threadId) as Promise<SlashList | { problem: string }>,
  gitView: (projectId, fetch) => ipcRenderer.invoke(channels.gitView, projectId, fetch) as Promise<GitView | { problem: string }>,
  pullRequest: (threadId) => ipcRenderer.invoke(channels.pullRequest, threadId) as Promise<PullRequestView | { problem: string }>,
  openPullRequest: (threadId) => ipcRenderer.invoke(channels.openPullRequest, threadId) as Promise<string | null>,
  stopAllAndQuit: () => ipcRenderer.invoke(channels.stopAllAndQuit) as Promise<CliReply>,
  onOpenThread(callback) {
    const listener = (_event: IpcRendererEvent, threadId: number) => callback(threadId);
    ipcRenderer.on(channels.openThread, listener);
    return () => {
      ipcRenderer.removeListener(channels.openThread, listener);
    };
  },
};

contextBridge.exposeInMainWorld('primum', api);

import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseChatPage, parseSlashList } from '@primum/server/chat';
import { parseGitView } from '@primum/server/git-view';
import type { Snapshot } from '@primum/server/snapshot';
import { channels } from './api.ts';
import { followServer } from './server-link.ts';

const serverMain = join(import.meta.dirname, '..', '..', 'server', 'src', 'main.ts');
const page = join(import.meta.dirname, 'index.html');

let window: BrowserWindow | undefined;
let latest: Snapshot | null = null;

if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
// Windows shows a desktop notification only for an app with an id.
if (process.platform === 'win32') app.setAppUserModelId(process.execPath);

let knownWaits: Set<number> | null = null;
// A notification stays referenced until it closes, so its click still arrives.
const notifications = new Set<Notification>();
const kindNames = { approval: 'Approval request', question: 'Question', unknown: 'The Agent asks in its terminal', error: 'Stop on error' } as const;

function notifyNewWaits(snapshot: Snapshot): void {
  const before = knownWaits;
  knownWaits = new Set(snapshot.waits.map((wait) => wait.id));
  if (before === null || !window || window.isFocused() || !Notification.isSupported()) return;
  for (const wait of snapshot.waits) {
    const thread = snapshot.threads.find((one) => one.id === wait.threadId);
    if (before.has(wait.id) || !thread) continue;
    const notification = new Notification({ title: thread.title, body: `Needs me: ${kindNames[wait.card.kind]}` });
    notifications.add(notification);
    notification.once('close', () => notifications.delete(notification));
    notification.once('click', () => {
      notifications.delete(notification);
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      window.webContents.send(channels.openThread, thread.id);
    });
    notification.show();
    process.stdout.write(`${JSON.stringify({ event: 'notification', thread: thread.id, kind: wait.card.kind })}\n`);
  }
}

app.whenReady().then(() => {
  const server = followServer(serverMain, (snapshot) => {
    latest = snapshot;
    window?.webContents.send(channels.snapshot, snapshot);
    notifyNewWaits(snapshot);
  });

  ipcMain.handle(channels.latestSnapshot, (event) => (fromPage(event) ? latest : null));
  ipcMain.handle(channels.run, (event, argv: unknown) => {
    if (!fromPage(event) || !isArgv(argv)) throw new Error('The page sent a request the window does not take.');
    return server.run(argv);
  });
  ipcMain.handle(channels.pickFolder, async (event) => {
    if (!fromPage(event) || !window) return null;
    const picked = await dialog.showOpenDialog(window, { title: 'Add project', properties: ['openDirectory'] });
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });
  ipcMain.handle(channels.chat, async (event, threadId: unknown, since: unknown) => {
    if (!fromPage(event) || !isCount(threadId) || !Number.isSafeInteger(since) || (since as number) < 0) return null;
    const answer = await server.get(`/threads/${threadId}/chat?since=${since as number}`);
    return answer?.status === 200 ? (parseChatPage(answer.body) ?? null) : null;
  });
  ipcMain.handle(channels.slashCommands, async (event, threadId: unknown) => {
    if (!fromPage(event) || !isCount(threadId)) return { problem: 'The page sent a request the window does not take.' };
    const answer = await server.get(`/threads/${threadId}/commands`);
    if (!answer) return { problem: 'Primum is not running.' };
    const list = answer.status === 200 ? parseSlashList(answer.body) : undefined;
    if (list) return list;
    const error = typeof answer.body === 'object' && answer.body !== null ? (answer.body as Record<string, unknown>)['error'] : undefined;
    return { problem: typeof error === 'string' ? error : `The Primum server answered ${answer.status}.` };
  });
  ipcMain.handle(channels.gitView, async (event, projectId: unknown, fetch: unknown) => {
    if (!fromPage(event) || !isCount(projectId) || typeof fetch !== 'boolean') return { problem: 'The page sent a request the window does not take.' };
    const answer = await server.get(`/projects/${projectId}/git${fetch ? '?fetch=1' : ''}`);
    if (!answer) return { problem: 'Primum is not running.' };
    const view = answer.status === 200 ? parseGitView(answer.body) : undefined;
    if (view) return view;
    const error = typeof answer.body === 'object' && answer.body !== null ? (answer.body as Record<string, unknown>)['error'] : undefined;
    return { problem: typeof error === 'string' ? error : `The Primum server answered ${answer.status}.` };
  });
  ipcMain.handle(channels.stopAllAndQuit, async (event) => {
    if (!fromPage(event)) throw new Error('The page sent a request the window does not take.');
    const reply = await server.run(['stop', '--all']);
    if (reply.exitCode === 0) app.quit();
    return reply;
  });

  const terminals = new Map<number, AbortController>();
  ipcMain.on(channels.terminalOpen, (event, subscription: unknown, threadId: unknown) => {
    if (!fromPage(event) || !isCount(subscription) || !isCount(threadId)) return;
    const abort = new AbortController();
    terminals.set(subscription, abort);
    const sender = event.sender;
    server.followTerminal(
      threadId,
      (terminalEvent) => {
        if (!sender.isDestroyed()) sender.send(channels.terminalEvent, subscription, terminalEvent);
      },
      abort.signal,
    );
    sender.once('destroyed', () => abort.abort());
  });
  ipcMain.on(channels.terminalClose, (event, subscription: unknown) => {
    if (!fromPage(event) || !isCount(subscription)) return;
    terminals.get(subscription)?.abort();
    terminals.delete(subscription);
  });
  ipcMain.on(channels.terminalInput, (event, threadId: unknown, data: unknown) => {
    if (!fromPage(event) || !isCount(threadId) || typeof data !== 'string' || data.length > 65_536) return;
    server.post(`/threads/${threadId}/terminal/input`, { data });
  });
  ipcMain.on(channels.terminalResize, (event, threadId: unknown, cols: unknown, rows: unknown) => {
    if (!fromPage(event) || !isCount(threadId) || !isCount(cols) || !isCount(rows)) return;
    server.post(`/threads/${threadId}/terminal/resize`, { cols, rows });
  });

  window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 640,
    minHeight: 400,
    title: 'Primum',
    backgroundColor: '#0a0a0b',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => {
    window = undefined;
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  void window.loadFile(page);
});

app.on('window-all-closed', () => app.quit());

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) < 2 ** 31;
}

function fromPage(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return event.senderFrame?.url === pathToFileURL(page).href;
}

function isArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 32 && value.every((arg) => typeof arg === 'string' && arg.length <= 65_536);
}

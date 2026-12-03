import { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, Menu, Notification, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseChatPage, parseSlashList } from '@primum/server/chat';
import { parseCommandList } from '@primum/server/commands-view';
import { fileMostBytes, parseFileList, parseFileRead, parseFileSaved, parseThreadDiff, type FolderRef } from '@primum/server/files-view';
import { parseGitView } from '@primum/server/git-view';
import { primumHome } from '@primum/server/home';
import { crashFolder, logFolder, openLog } from '@primum/server/log';
import { logProcess } from '@primum/server/process-watch';
import { bundled, bundleVariable } from '@primum/server/programs';
import { parsePullRequestView } from '@primum/server/pull-request-view';
import type { Snapshot } from '@primum/server/snapshot';
import { parseTerminalRef, terminalRoute } from '@primum/server/terminal-protocol';
import { parseToolCheck } from '@primum/server/tool-check-view';
import { appId, channels } from './api.ts';
import { followServer } from './server-link.ts';

// A packaged app runs the server from its bundle, outside app.asar, and tells it where the
// bundle is; in development it runs from source.
const bundle = app.isPackaged ? join(process.resourcesPath, 'bundle') : undefined;
const serverProgram = bundle === undefined
  ? { main: join(import.meta.dirname, '..', '..', 'server', 'src', 'main.ts'), env: {} }
  : { main: join(bundle, bundled.server), env: { [bundleVariable]: bundle } };
const page = join(import.meta.dirname, 'index.html');

const refused = { problem: 'The page sent a request the window does not take.' };

let window: BrowserWindow | undefined;
let latest: Snapshot | null = null;

const home = primumHome();
const log = openLog(home, 'window');
// Before ready, so a crash at start leaves a dump too. The dumps stay on this machine; only
// a Diagnostics bundle with Add crash dumps carries them, and the server keeps the 5 newest.
app.setPath('crashDumps', crashFolder(home));
crashReporter.start({ uploadToServer: false });
// Memory and CPU of every process of the window: the main one, the page, the GPU.
logProcess(log, () => {
  const metrics = app.getAppMetrics();
  const sum = (of: (metric: Electron.ProcessMetric) => number) => metrics.reduce((total, metric) => total + of(metric), 0);
  return { memoryMb: Math.round(sum((metric) => metric.memory.workingSetSize) / 1024), cpuPercent: Math.round(sum((metric) => metric.cpu.percentCPUUsage) * 10) / 10 };
});
// A clean exit or a kill from outside is not a crash.
const logGone = (kind: string, reason: string, exitCode: number) => {
  if (reason !== 'clean-exit' && reason !== 'killed') log.write({ event: 'process-gone', process: kind, reason, exitCode });
};
app.on('render-process-gone', (_event, _contents, details) => logGone('page', details.reason, details.exitCode));
app.on('child-process-gone', (_event, details) => logGone(details.type, details.reason, details.exitCode));
app.on('will-quit', () => log.write({ event: 'window-stop', pid: process.pid }));

if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
// Windows shows a desktop notification only for an app with an id; an installed app has the
// id that its installer gave the Start menu shortcut.
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? appId : process.execPath);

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

let notifiedUpdate: string | null = null;

// One notification per release, while the window is not in focus.
function notifyUpdate(snapshot: Snapshot): void {
  const version = snapshot.update?.version;
  if (version === undefined || version === notifiedUpdate || !window || window.isFocused() || !Notification.isSupported()) return;
  notifiedUpdate = version;
  const notification = new Notification({ title: `Primum ${version} is ready`, body: 'Open Primum to install it.' });
  notifications.add(notification);
  notification.once('close', () => notifications.delete(notification));
  notification.once('click', () => {
    notifications.delete(notification);
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  notification.show();
  process.stdout.write(`${JSON.stringify({ event: 'notification', update: version })}\n`);
}

app.whenReady().then(() => {
  const server = followServer(serverProgram, (snapshot) => {
    latest = snapshot;
    window?.webContents.send(channels.snapshot, snapshot);
    notifyNewWaits(snapshot);
    notifyUpdate(snapshot);
    // The installer replaces the window too, and starts Primum again when it is done.
    if (snapshot.update?.step === 'installing') app.quit();
  });

  // A GET, or a POST when there is a `body`.
  async function read<T>(path: string, parse: (body: unknown) => T | undefined, body?: unknown): Promise<T | { problem: string }> {
    const answer = body === undefined ? await server.get(path) : await server.submit(path, body);
    if (!answer) return { problem: 'Primum is not running.' };
    const parsed = answer.status === 200 ? parse(answer.body) : undefined;
    if (parsed) return parsed;
    const error = typeof answer.body === 'object' && answer.body !== null ? (answer.body as Record<string, unknown>)['error'] : undefined;
    return { problem: typeof error === 'string' ? error : `The Primum server answered ${answer.status}.` };
  }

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
  ipcMain.handle(channels.slashCommands, (event, threadId: unknown) => {
    if (!fromPage(event) || !isCount(threadId)) return refused;
    return read(`/threads/${threadId}/commands`, parseSlashList);
  });
  ipcMain.handle(channels.gitView, (event, projectId: unknown, fetch: unknown) => {
    if (!fromPage(event) || !isCount(projectId) || typeof fetch !== 'boolean') return refused;
    return read(`/projects/${projectId}/git${fetch ? '?fetch=1' : ''}`, parseGitView);
  });
  ipcMain.handle(channels.pullRequest, (event, threadId: unknown) => {
    if (!fromPage(event) || !isCount(threadId)) return refused;
    return read(`/threads/${threadId}/pr`, parsePullRequestView);
  });
  ipcMain.handle(channels.openPullRequest, async (event, threadId: unknown) => {
    if (!fromPage(event) || !isCount(threadId)) return refused.problem;
    const view = await read(`/threads/${threadId}/pr`, parsePullRequestView);
    if ('problem' in view) return view.problem;
    if (!view.pullRequest) return `${view.branch} has no pull request on ${view.host}.`;
    const link = URL.parse(view.pullRequest.url);
    if (link?.protocol !== 'https:') return `Primum opens only an https link, and the pull request link is ${view.pullRequest.url}.`;
    try {
      await shell.openExternal(link.href);
      return null;
    } catch {
      return `The browser did not open ${link.href}.`;
    }
  });
  ipcMain.handle(channels.files, (event, where: unknown) => {
    if (!fromPage(event) || !isFolderRef(where)) return refused;
    return read(`${folderPath(where)}/files`, parseFileList);
  });
  ipcMain.handle(channels.readFile, (event, where: unknown, path: unknown) => {
    if (!fromPage(event) || !isFolderRef(where) || !isFilePath(path)) return refused;
    return read(`${folderPath(where)}/file?path=${encodeURIComponent(path)}`, parseFileRead);
  });
  ipcMain.handle(channels.saveFile, (event, where: unknown, path: unknown, text: unknown, version: unknown) => {
    if (!fromPage(event) || !isFolderRef(where) || !isFilePath(path)) return refused;
    if (typeof text !== 'string' || typeof version !== 'string' || version.length > 128) return refused;
    // One UTF-16 unit is one UTF-8 byte at least, so a longer text is over the limit too.
    if (text.length > fileMostBytes) return { problem: `Primum saves a file of ${fileMostBytes / 1024 / 1024} MB at most.` };
    return read(`${folderPath(where)}/file`, parseFileSaved, { path, text, version });
  });
  ipcMain.handle(channels.diff, (event, threadId: unknown) => {
    if (!fromPage(event) || !isCount(threadId)) return refused;
    return read(`/threads/${threadId}/diff`, parseThreadDiff);
  });
  ipcMain.handle(channels.commands, (event) => {
    if (!fromPage(event)) return refused;
    return read('/commands', parseCommandList);
  });
  ipcMain.handle(channels.toolCheck, (event) => {
    if (!fromPage(event)) return refused;
    return read('/tools', parseToolCheck);
  });
  ipcMain.handle(channels.copy, (event, text: unknown) => {
    if (!fromPage(event) || typeof text !== 'string' || text.length > 4096) return false;
    clipboard.writeText(text);
    return true;
  });
  let shownLogged = false;
  ipcMain.on(channels.shown, (event) => {
    if (!fromPage(event) || shownLogged) return;
    shownLogged = true;
    // From the start of this process, so it holds the start of Electron too.
    log.write({ event: 'window-start', pid: process.pid, ms: Math.round(performance.now()), joined: !server.startedServer() });
  });
  ipcMain.handle(channels.saveDiagnostics, async (event, crashDumps: unknown) => {
    if (!fromPage(event) || typeof crashDumps !== 'boolean') return refused.problem;
    const saved = await read('/diagnostics', savedPath, { crashDumps, folder: app.getPath('downloads') });
    if ('problem' in saved) return saved.problem;
    shell.showItemInFolder(saved.path);
    return null;
  });
  ipcMain.handle(channels.openLogsFolder, async (event) => {
    if (!fromPage(event)) return refused.problem;
    const folder = logFolder(home);
    mkdirSync(folder, { recursive: true });
    const problem = await shell.openPath(folder);
    return problem === '' ? null : `The logs folder did not open: ${problem}`;
  });
  ipcMain.handle(channels.stopAllAndQuit, async (event) => {
    if (!fromPage(event)) throw new Error('The page sent a request the window does not take.');
    const reply = await server.run(['stop', '--all']);
    if (reply.exitCode === 0) app.quit();
    return reply;
  });

  const terminals = new Map<number, AbortController>();
  ipcMain.on(channels.terminalOpen, (event, subscription: unknown, value: unknown) => {
    const ref = parseTerminalRef(value);
    if (!fromPage(event) || !isCount(subscription) || !ref) return;
    const abort = new AbortController();
    terminals.set(subscription, abort);
    const sender = event.sender;
    server.followTerminal(
      terminalRoute(ref),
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
  ipcMain.on(channels.terminalInput, (event, value: unknown, data: unknown) => {
    const ref = parseTerminalRef(value);
    if (!fromPage(event) || !ref || typeof data !== 'string' || data.length > 65_536) return;
    server.post(`${terminalRoute(ref)}/input`, { data });
  });
  ipcMain.on(channels.terminalResize, (event, value: unknown, cols: unknown, rows: unknown) => {
    const ref = parseTerminalRef(value);
    if (!fromPage(event) || !ref || !isCount(cols) || !isCount(rows)) return;
    server.post(`${terminalRoute(ref)}/resize`, { cols, rows });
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

function savedPath(body: unknown): { path: string } | undefined {
  const path = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['path'] : undefined;
  return typeof path === 'string' && isAbsolute(path) ? { path } : undefined;
}

function isFolderRef(value: unknown): value is FolderRef {
  if (typeof value !== 'object' || value === null) return false;
  const { kind, id } = value as Record<string, unknown>;
  return (kind === 'thread' || kind === 'project') && isCount(id);
}

function folderPath(where: FolderRef): string {
  return `/${where.kind === 'thread' ? 'threads' : 'projects'}/${where.id}`;
}

// The server checks the path itself; this only keeps a request small.
function isFilePath(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 4096;
}

function fromPage(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return event.senderFrame?.url === pathToFileURL(page).href;
}

function isArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 32 && value.every((arg) => typeof arg === 'string' && arg.length <= 65_536);
}

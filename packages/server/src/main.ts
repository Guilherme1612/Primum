import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { runCli } from './cli.ts';
import { commandList } from './commands.ts';
import { openEvents } from './events.ts';
import { fileList, readFile, saveFile, threadDiff } from './files.ts';
import { primumHome } from './home.ts';
import { send, sseEvent, startEventStream } from './http-kit.ts';
import { startHttp, type Answer } from './http.ts';
import { chatPage, slashList } from './chat-feed.ts';
import { gitView } from './git-lanes.ts';
import { watchSettings } from './settings.ts';
import { diagnosticsAnswer, pruneLogs } from './diagnostics.ts';
import { logProcess, openLog, sampleEveryMs } from './log.ts';
import { agentModules, gitHostModules, releaseHost } from './modules/index.ts';
import { pullRequestView } from './pull-request.ts';
import { claimRunFile, readRunFile, removeRunFileIfOurs, writeRunFile } from './run-file.ts';
import { readSavedOutput, savedOutputPath } from './saved-output.ts';
import { snapshot } from './snapshot.ts';
import { installPrimum } from './primum-bin.ts';
import { applyTerminalSignal, backfillThread, runHook, watchAgents } from './signals.ts';
import { openStore } from './store.ts';
import { linkTerminalHost } from './terminal-host.ts';
import { openShells } from './shell.ts';
import { parseTerminalInput, parseTerminalSize, terminalIdOf, terminalIdOfThread } from './terminal-protocol.ts';
import { holdLimitMs, openStatusBoard } from './thread-status.ts';
import { openUpdates } from './update.ts';

const home = primumHome();
mkdirSync(home, { recursive: true });

if (!claimRunFile(home, 'run.json')) {
  const running = readRunFile(home);
  process.stderr.write(running ? `Primum is already running (pid ${running.pid}, port ${running.port}).\n` : 'Primum is already running.\n');
  process.exit(1);
}

const log = openLog(home, 'server', () => settings.current().logLevel);
const settings = watchSettings(home, log, () => events.publish());
logProcess(log);
pruneLogs(home);
setInterval(() => pruneLogs(home), sampleEveryMs()).unref();
const store = openStore(home);
const modules = agentModules();
const host = linkTerminalHost(home);
const testHoldMs = Number(process.env['PRIMUM_TEST_HOLD_MS']);
const holdMs = process.env['PRIMUM_TEST_MODULES'] === '1' && Number.isInteger(testHoldMs) && testHoldMs > 0 ? testHoldMs : holdLimitMs;
const statuses = openStatusBoard(store, log, { holdMs, onChange: () => events.publish() });
const shells = openShells({ host, store, home });
const updates = openUpdates({ home, log, host }, releaseHost(), { changed: () => events.publish(), quit: stop });
const deps = { store, log, home, host, modules, hosts: gitHostModules(), statuses, primum: installPrimum(home, log), settings, shells, updates };
const token = randomBytes(32).toString('hex');
const events = openEvents(() => snapshot(deps));
const backfillDelayMs = 1_000;
const backfilled = new Set<number>();
const listing = new Map<number, Promise<Answer>>();
host.followSignals(
  (signal) => {
    if (applyTerminalSignal(signal, deps)) events.publish();
  },
  () => {
    statuses.recover(() => false);
    shells.recover([]);
    events.publish();
  },
);
const runningTerminals = (await host.list()).filter((terminal) => terminal.running).map((terminal) => terminal.id);
statuses.recover((threadId) => runningTerminals.includes(terminalIdOfThread(threadId)));
shells.recover(runningTerminals);
watchAgents(deps, () => events.publish());
const { server, port } = await startHttp(token, log, {
  async cli(request) {
    const reply = await runCli(request, deps);
    events.publish();
    return reply;
  },
  async hook(call, closed) {
    const { reply, finished } = runHook(call, deps, closed);
    events.publish();
    if (finished !== undefined) {
      setTimeout(() => {
        if (backfillThread(finished, deps)) events.publish();
      }, backfillDelayMs);
    }
    return await reply;
  },
  events: (response) => events.attach(response),
  async terminalStream(kind, threadId, response) {
    const thread = store.threadById(threadId);
    if (!thread || (kind === 'shell' && thread.state === 'archived')) return send(response, 404, { error: 'not found' });
    if (thread.state === 'archived') {
      startEventStream(response);
      response.write(sseEvent('output', JSON.stringify(readSavedOutput(savedOutputPath(home, terminalIdOfThread(threadId))))));
      return;
    }
    await host.relay(terminalIdOf(kind, threadId), response);
  },
  async terminalInput(kind, threadId, body) {
    const data = parseTerminalInput(body);
    if (data === undefined) return 400;
    return store.threadById(threadId) ? host.input(terminalIdOf(kind, threadId), data) : 404;
  },
  async terminalResize(kind, threadId, body) {
    const size = parseTerminalSize(body);
    if (!size) return 400;
    return store.threadById(threadId) ? host.resize(terminalIdOf(kind, threadId), size) : 404;
  },
  commandList: () => ({ status: 200, body: commandList() }),
  async chat(threadId, since) {
    if (!store.threadById(threadId)) return { status: 404, body: { error: 'not found' } };
    if (!backfilled.has(threadId)) {
      backfilled.add(threadId);
      if (backfillThread(threadId, deps)) events.publish();
    }
    return { status: 200, body: chatPage(threadId, since, store) };
  },
  slashCommands(threadId) {
    const running = listing.get(threadId);
    if (running) return running;
    const answer = (async (): Promise<Answer> => {
      const thread = store.threadById(threadId);
      const module = thread && modules.find((candidate) => candidate.id === thread.agent);
      if (!thread || !module) return { status: 404, body: { error: 'not found' } };
      const list = await slashList(thread, module, deps.primum);
      return 'problem' in list ? { status: 502, body: { error: list.problem } } : { status: 200, body: list };
    })().finally(() => listing.delete(threadId));
    listing.set(threadId, answer);
    return answer;
  },
  async gitView(projectId, fetch) {
    const view = await gitView(deps, projectId, fetch);
    if (!('result' in view)) return { status: 200, body: view };
    return { status: view.result === 'refused' ? 404 : 502, body: { error: 'message' in view ? view.message : view.result } };
  },
  pullRequest: (threadId) => pullRequestView(deps, threadId),
  files: (where) => fileList(deps, where),
  readFile: (where, path) => readFile(deps, where, path),
  saveFile: (where, body) => saveFile(deps, where, body),
  diff: (threadId) => threadDiff(deps, threadId),
  diagnostics: (body) => diagnosticsAnswer(body, deps),
});
writeRunFile(home, { version: 1, pid: process.pid, port, token, startedAt: new Date().toISOString() });
log.write({ event: 'server-start', pid: process.pid, port });
process.stdout.write(`Primum server is running on 127.0.0.1:${port}. Home: ${home}\n`);

function stop(): void {
  server.close();
  server.closeAllConnections();
  removeRunFileIfOurs(home, token);
  log.write({ event: 'server-stop', pid: process.pid });
  settings.close();
  store.close();
  process.exit(0);
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { runCli } from './cli.ts';
import { openEvents } from './events.ts';
import { primumHome } from './home.ts';
import { send, sseEvent, startEventStream } from './http-kit.ts';
import { startHttp, type Answer } from './http.ts';
import { chatPage, slashList } from './chat-feed.ts';
import { gitView } from './git-lanes.ts';
import { readSettings } from './settings.ts';
import { openLog } from './log.ts';
import { agentModules, gitHostModules } from './modules/index.ts';
import { pullRequestView } from './pull-request.ts';
import { claimRunFile, readRunFile, removeRunFileIfOurs, writeRunFile } from './run-file.ts';
import { readSavedOutput, savedOutputPath } from './saved-output.ts';
import { snapshot } from './snapshot.ts';
import { installPrimum } from './primum-bin.ts';
import { applyTerminalSignal, backfillThread, runHook } from './signals.ts';
import { openStore } from './store.ts';
import { linkTerminalHost } from './terminal-host.ts';
import { parseTerminalInput, parseTerminalSize, terminalIdOfThread } from './terminal-protocol.ts';
import { holdLimitMs, openStatusBoard } from './thread-status.ts';

const home = primumHome();
mkdirSync(home, { recursive: true });

if (!claimRunFile(home, 'run.json')) {
  const running = readRunFile(home);
  process.stderr.write(running ? `Primum is already running (pid ${running.pid}, port ${running.port}).\n` : 'Primum is already running.\n');
  process.exit(1);
}

const log = openLog(home);
const store = openStore(home);
const modules = agentModules();
const host = linkTerminalHost(home);
const testHoldMs = Number(process.env['PRIMUM_TEST_HOLD_MS']);
const holdMs = process.env['PRIMUM_TEST_MODULES'] === '1' && Number.isInteger(testHoldMs) && testHoldMs > 0 ? testHoldMs : holdLimitMs;
const statuses = openStatusBoard(store, log, { holdMs, onChange: () => events.publish() });
const deps = { store, log, home, host, modules, hosts: gitHostModules(), statuses, primum: installPrimum(home, log) };
const settings = readSettings(home);
const token = randomBytes(32).toString('hex');
const events = openEvents(() => snapshot(store, modules, settings, statuses));
const backfillDelayMs = 1_000;
const backfilled = new Set<number>();
const listing = new Map<number, Promise<Answer>>();
host.followSignals(
  (signal) => {
    if (applyTerminalSignal(signal, deps)) events.publish();
  },
  () => {
    statuses.recover(() => false);
    events.publish();
  },
);
const runningTerminals = new Set((await host.list()).filter((terminal) => terminal.running).map((terminal) => terminal.id));
statuses.recover((threadId) => runningTerminals.has(terminalIdOfThread(threadId)));
const { server, port } = await startHttp(token, {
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
  async terminalStream(threadId, response) {
    const thread = store.threadById(threadId);
    if (!thread) return send(response, 404, { error: 'not found' });
    if (thread.state === 'archived') {
      startEventStream(response);
      response.write(sseEvent('output', JSON.stringify(readSavedOutput(savedOutputPath(home, terminalIdOfThread(threadId))))));
      return;
    }
    await host.relay(terminalIdOfThread(threadId), response);
  },
  async terminalInput(threadId, body) {
    const data = parseTerminalInput(body);
    if (data === undefined) return 400;
    return store.threadById(threadId) ? host.input(terminalIdOfThread(threadId), data) : 404;
  },
  async terminalResize(threadId, body) {
    const size = parseTerminalSize(body);
    if (!size) return 400;
    return store.threadById(threadId) ? host.resize(terminalIdOfThread(threadId), size) : 404;
  },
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
});
writeRunFile(home, { version: 1, pid: process.pid, port, token, startedAt: new Date().toISOString() });
log.write({ event: 'server-start', pid: process.pid, port });
process.stdout.write(`Primum server is running on 127.0.0.1:${port}. Home: ${home}\n`);

function stop(): void {
  server.close();
  server.closeAllConnections();
  removeRunFileIfOurs(home, token);
  log.write({ event: 'server-stop', pid: process.pid });
  store.close();
  process.exit(0);
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

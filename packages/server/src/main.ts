import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openAgentVersions, readTooOld } from './agent-version.ts';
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
import { openLog } from './log.ts';
import { logProcess, sampleEveryMs } from './process-watch.ts';
import { agentModules, gitHostModules, releaseHost } from './modules/index.ts';
import { pullRequestView } from './pull-request.ts';
import { claimRunFile, readRunFile, removeRunFileIfOurs, writeRunFile } from './run-file.ts';
import { readSavedOutput, savedOutputPath } from './saved-output.ts';
import { snapshot } from './snapshot.ts';
import { installPrimum } from './primum-bin.ts';
import { applyTerminalSignal, backfillThread, runHook, watchAgents } from './signals.ts';
import { openStore, type Thread } from './store.ts';
import { linkTerminalHost } from './terminal-host.ts';
import { openShells } from './shell.ts';
import { parseTerminalInput, parseTerminalSize, terminalIdOf, terminalIdOfThread, type TerminalRef } from './terminal-protocol.ts';
import { toolCheck } from './tool-check.ts';
import { testMs } from './test-knobs.ts';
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
const statuses = openStatusBoard(store, log, { holdMs: testMs('HOLD_MS', holdLimitMs), onChange: () => events.publish() });
const shells = openShells({ host, store, home });
const updates = openUpdates({ home, log, host }, releaseHost(), { changed: () => events.publish(), quit: stop });
const agentVersions = openAgentVersions(() => events.publish());
const deps = { store, log, home, host, modules, hosts: gitHostModules(), statuses, primum: installPrimum(home, log), settings, shells, updates, agentVersions };
// The window opens the Tool check at the first launch: no marker yet and no Project, so a user
// from before the Tool check gets none. Only the first window's first snapshot carries it.
const firstLaunchMarker = join(home, 'first-launch-done');
let firstLaunch = !existsSync(firstLaunchMarker) && store.listProjects().length === 0;
const token = randomBytes(32).toString('hex');
const events = openEvents(
  () => snapshot(deps, { firstLaunch }),
  () => {
    if (!firstLaunch) return;
    firstLaunch = false;
    try {
      writeFileSync(firstLaunchMarker, '');
    } catch {
      // A marker Primum cannot write shows the Tool check again at the next start, no worse.
    }
  },
);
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
// The New thread dialog marks an Agent that is too old, so its version is read at start.
void readTooOld(deps).catch(() => {});

// The Thread of a Thread's terminal while it is in the store; null for the sign-in terminal of
// a git host CLI, which has none; undefined for a terminal the window may not reach.
function known(ref: TerminalRef): Thread | null | undefined {
  if (ref.kind === 'sign-in') return deps.hosts.some((module) => module.cli === ref.tool) ? null : undefined;
  return store.threadById(ref.threadId);
}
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
  async terminalStream(ref, response) {
    const thread = known(ref);
    if (thread === undefined) return send(response, 404, { error: 'not found' });
    if (thread?.state === 'archived') {
      if (ref.kind === 'shell') return send(response, 404, { error: 'not found' });
      startEventStream(response);
      response.write(sseEvent('output', JSON.stringify(readSavedOutput(savedOutputPath(home, terminalIdOfThread(thread.id))))));
      return;
    }
    await host.relay(terminalIdOf(ref), response);
  },
  async terminalInput(ref, body) {
    const data = parseTerminalInput(body);
    if (data === undefined) return 400;
    return known(ref) === undefined ? 404 : host.input(terminalIdOf(ref), data);
  },
  async terminalResize(ref, body) {
    const size = parseTerminalSize(body);
    if (!size) return 400;
    return known(ref) === undefined ? 404 : host.resize(terminalIdOf(ref), size);
  },
  commandList: () => ({ status: 200, body: commandList() }),
  toolCheck: async () => ({ status: 200, body: await toolCheck(deps, releaseHost()) }),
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

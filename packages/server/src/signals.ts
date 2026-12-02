import { backfill, readHook } from './chat-feed.ts';
import type { CliReply } from './cli.ts';
import { parseJson } from './http-kit.ts';
import type { Deps } from './outcome.ts';
import type { Thread } from './store.ts';
import { threadIdOfShell, threadIdOfTerminal, type TerminalSignal } from './terminal-protocol.ts';
import { oscSignal } from './thread-status.ts';
import { threadAt } from './thread.ts';
import { threadOfToken } from './thread-token.ts';

export type HookCall = { agent: string; event: string; input: string; threadToken?: string };

export function parseHookCall(body: unknown, threadToken: string | undefined): HookCall | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { agent, event, input } = body as Record<string, unknown>;
  if (typeof agent !== 'string' || !/^[a-z0-9-]{1,40}$/.test(agent)) return undefined;
  if (typeof event !== 'string' || !/^[A-Za-z]{1,64}$/.test(event)) return undefined;
  if (typeof input !== 'string') return undefined;
  return { agent, event, input, ...(threadToken === undefined ? {} : { threadToken }) };
}

// A hook gets "no decision" back at once, unless it asks the user: then the reply waits
// for the card's answer, or for the Agent to move on, or for the hold limit. `closed`
// aborts when the hook process went away. `finished` names the Thread whose turn the hook
// ended.
export function runHook(
  { agent, event, input, threadToken }: HookCall,
  deps: Deps,
  closed: AbortSignal,
): { reply: Promise<CliReply>; finished?: number } {
  const { store, log, modules, statuses } = deps;
  const module = modules.find((candidate) => candidate.id === agent);
  const thread = threadToken === undefined ? undefined : threadOfToken(store, threadToken);
  const known = module !== undefined && thread !== undefined && thread.agent === module.id;
  const started = performance.now();
  const logged = (held: boolean) =>
    log.write({ event: 'hook', agent, hook: event, thread: thread?.id ?? null, result: known ? 'ok' : 'refused', ms: Math.round(performance.now() - started), held });
  if (!known) {
    logged(false);
    return { reply: Promise.resolve(noDecision) };
  }
  const parsed = parseJson(input);
  const report = module.hookReport?.(event, parsed);
  const held = report ? statuses.hook(thread.id, report, closed).reply : undefined;
  readHook(thread, module, event, parsed, deps);
  const reply = held ? held.then((stdout) => ({ ...noDecision, stdout })) : Promise.resolve(noDecision);
  void reply.then(() => logged(held !== undefined));
  return { reply, ...(report?.turn === 'finished' && report.from === undefined ? { finished: thread.id } : {}) };
}

const noDecision: CliReply = { stdout: '', stderr: '', exitCode: 0 };

// Starts the watch of each module whose Agent reports through its own server. A report
// counts only for a running Thread of that module.
export function watchAgents({ store, log, modules, statuses }: Deps, changed: () => void): void {
  for (const module of modules) {
    const mine = (thread: Thread | undefined): thread is Thread => thread?.agent === module.id && thread.state === 'running';
    module.watch?.({
      threads: () => store.listThreads().filter(mine).map((thread) => thread.id),
      threadAt: (folder) => threadAt(store, folder, mine)?.id,
      report(threadId, report, closed) {
        if (mine(store.threadById(threadId)) && statuses.hook(threadId, report, closed).changed) changed();
      },
      sessionStarted(threadId, session) {
        if (mine(store.threadById(threadId))) store.setThreadAgentSession(threadId, session);
      },
      log: (step) => log.write({ event: 'agent-watch', agent: module.id, step }),
    });
  }
}

export function backfillThread(threadId: number, { store, log, modules }: Deps): boolean {
  const thread = store.threadById(threadId);
  const module = thread && modules.find((candidate) => candidate.id === thread.agent);
  return thread !== undefined && module !== undefined && backfill(thread, module, { store, log });
}

// A Thread shell raises no status: only its exit counts, which closes it.
export function applyTerminalSignal(signal: TerminalSignal, { store, modules, statuses, shells }: Deps): boolean {
  const shellOf = threadIdOfShell(signal.terminal);
  if (shellOf !== undefined) return signal.source === 'exit' && shells.exited(shellOf);
  const threadId = threadIdOfTerminal(signal.terminal);
  const thread = threadId === undefined ? undefined : store.threadById(threadId);
  if (!thread) return false;
  if (signal.source === 'exit') return statuses.exited(thread.id, signal.exitCode);
  const module = modules.find((candidate) => candidate.id === thread.agent);
  const agentSignal = signal.source === 'osc' ? oscSignal(signal.report) : module?.titleSignal?.(signal.title);
  return agentSignal !== undefined && statuses.terminal(thread.id, signal.source, agentSignal);
}

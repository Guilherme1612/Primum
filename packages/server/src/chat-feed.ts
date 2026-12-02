import { dirname } from 'node:path';
import type { AgentModule } from './agent-module.ts';
import { backfillChanges, kindName, type ChatPage, type SlashList } from './chat.ts';
import { agentEnv, findProgram } from './launch.ts';
import type { Log } from './log.ts';
import type { Store, Thread } from './store.ts';

// Feeds a Thread's Chat view: each hook call goes through its module's reader into the
// store, and the Agent's own session record fills in what the hooks missed. Each gives
// `true` when the Thread's Chat view changed.

type FeedDeps = { store: Store; log: Log };

export function readHook(thread: Thread, module: AgentModule, event: string, input: unknown, deps: FeedDeps): boolean {
  if (!module.reader || thread.readerDrift !== null) return false;
  const step = module.reader.hook(event, input);
  if (!step) return false;
  if ('drift' in step) return drift(thread, step.drift, deps);
  const before = deps.store.chatTurn(thread.id, step.turn);
  const blocks = step.change(before?.blocks ?? []);
  if (before && JSON.stringify(before.blocks) === JSON.stringify(blocks)) return false;
  deps.store.saveChatTurn(thread.id, { id: step.turn, blocks });
  return true;
}

export function backfill(thread: Thread, module: AgentModule, deps: FeedDeps): boolean {
  if (!module.reader?.record || thread.readerDrift !== null) return false;
  let record: ReturnType<NonNullable<typeof module.reader.record>>;
  try {
    record = module.reader.record({ sessionId: thread.agentSession, worktree: thread.worktree });
  } catch {
    return false;
  }
  if ('drift' in record) return drift(thread, record.drift, deps);
  const changes = backfillChanges(deps.store.chatTurns(thread.id), record);
  for (const { turn, position } of changes) deps.store.saveChatTurn(thread.id, turn, position);
  return changes.length > 0;
}

// What `GET /threads/<id>/chat?since=<version>` answers: the turns changed after `since`.
export function chatPage(threadId: number, since: number, store: Store): ChatPage {
  const turns = store.chatTurns(threadId, since);
  return { version: turns.reduce((latest, turn) => Math.max(latest, turn.version), since), turns };
}

export async function slashList(thread: Thread, module: AgentModule, primum: string): Promise<SlashList | { problem: string }> {
  const menu = module.menuCommands ?? {};
  if (!module.slashCommands) return { commands: [], menu };
  const program = findProgram(module.command);
  if (!program) return { problem: `There is no ${module.command} on the PATH.` };
  try {
    const commands = await module.slashCommands({ program, cwd: thread.worktree, env: agentEnv(module, dirname(primum)) });
    return { commands, menu };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : 'The Agent did not list its commands.' };
  }
}

function drift(thread: Thread, kind: string, { store, log }: FeedDeps): boolean {
  const name = kindName(kind);
  store.setReaderDrift(thread.id, name);
  log.write({ event: 'reader-drift', thread: thread.id, kind: name });
  return true;
}

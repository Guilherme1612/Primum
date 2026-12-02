import type { AgentSignal, Answer, AskCard, HookReport } from './agent-module.ts';
import type { Log } from './log.ts';
import type { Store, ThreadStatus } from './store.ts';
import type { OscReport } from './terminal-protocol.ts';

// Where a Thread's status comes from, strongest first: the Agent's hooks, its OSC 7501
// reports, then its terminal title. Once a stronger source has spoken in this run of the
// Agent, a weaker one is ignored, with one exception: a weaker source may end a wait,
// because a plain "No" in the terminal fires no hook.
export type SignalSource = 'hook' | 'osc' | 'title';

const strength: Record<SignalSource, number> = { hook: 3, osc: 2, title: 1 };

export const holdLimitMs = 570_000;

// `restart`: a restart of the server ended the Agent; opening the Thread resumes it.
export type ErrorCard = { kind: 'error'; reason: string; text: string; exited: boolean; restart: boolean };

export const restartReason = 'The Agent was interrupted by a restart.';
// The Agent waits for an answer, but a restart of the server lost what it asks. Only its
// terminal still shows it.
export type UnknownCard = { kind: 'unknown' };
export type Card = AskCard | UnknownCard | ErrorCard;

// One Needs me item, shown as one card: an Approval request, a Question or a Stop on
// error. Ids grow, so the oldest comes first. `subagent` names the type of the subagent
// that asks; `held` is true while a hook call waits for the answer.
export type Wait = { id: number; threadId: number; card: Card; subagent: string | null; held: boolean };

// `detach` lets go of the hold's timer and of its `closed` signal.
type Hold = { settle(stdout: string): void; reply(answer: Answer): string; detach(): void; since: number };

type Item = {
  id: number;
  threadId: number;
  card: Card;
  subagent: string | null;
  from: string | null;
  // The call or the ask it waits for, from the ask's `key` or its `id`.
  callId: string | null;
  hold: Hold | null;
};

type Board = {
  turn: 'working' | 'finished' | null;
  strongest: number;
  blocked: boolean;
  items: Item[];
  started: { from: string | null; id: string; key: string }[];
};

export type StatusBoard = {
  // A new run of the Agent, or its stop: no status, no card, and every source counts again.
  reset(threadId: number): void;
  // A hook call's report. `reply` is set when the call waits for an answer: it gives what
  // the hook prints. `closed` aborts when the hook process went away.
  hook(threadId: number, report: HookReport, closed: AbortSignal): { changed: boolean; reply?: Promise<string> };
  terminal(threadId: number, source: 'osc' | 'title', signal: AgentSignal): boolean;
  // The Agent's process ended without a stop from Primum.
  exited(threadId: number, exitCode: number | null): boolean;
  answer(threadId: number, waitId: number, answer: Answer): 'answered' | 'gone' | 'not-held';
  waits(): Wait[];
  // A hook call of the Thread's Agent arrived since the server started.
  heardHooks(threadId: number): boolean;
  // Runs when the server starts, when only the stored status is left and no hook call holds
  // anything, and when the terminal host ends. `running` tells whether the terminal host
  // still runs the Thread's Agent.
  recover(running: (threadId: number) => boolean): void;
};

export function openStatusBoard(store: Store, log: Log, options: { holdMs: number; onChange(): void }): StatusBoard {
  const boards = new Map<number, Board>();
  // A stop and a resume keep it: the user's trust of the hooks outlives one run of the Agent.
  const heard = new Set<number>();
  let nextId = 1;
  let version = 0;

  const isAsk = (item: Item) => item.card.kind !== 'error';
  const newBoard = (turn: Board['turn']): Board => ({ turn, strongest: 0, blocked: false, items: [], started: [] });

  function live(threadId: number): Board | undefined {
    const thread = store.threadById(threadId);
    if (!thread || thread.state !== 'running') return undefined;
    let board = boards.get(threadId);
    if (!board) {
      board = newBoard(thread.status === 'needs-me' ? null : thread.status);
      boards.set(threadId, board);
    }
    return board;
  }

  function open(threadId: number, board: Board, fields: Pick<Item, 'card' | 'subagent' | 'from' | 'callId'>): Item {
    const item: Item = { id: nextId++, threadId, hold: null, ...fields };
    board.items.push(item);
    version += 1;
    log.write({ event: 'wait-open', thread: threadId, card: item.id, kind: item.card.kind, subagent: item.from !== null });
    return item;
  }

  function endHold(item: Item, stdout: string, how: 'answer' | 'released' | 'limit' | 'closed'): void {
    const hold = item.hold;
    if (!hold) return;
    hold.detach();
    item.hold = null;
    version += 1;
    log.write({ event: 'hold-end', thread: item.threadId, card: item.id, how, ms: Date.now() - hold.since });
    hold.settle(stdout);
  }

  // `limitMs` null: the hold has no time limit.
  function holdItem(item: Item, reply: Hold['reply'], closed: AbortSignal, limitMs: number | null): Promise<string> {
    endHold(item, '', 'released');
    return new Promise((settle) => {
      const end = (how: 'limit' | 'closed') => {
        endHold(item, '', how);
        options.onChange();
      };
      const timer = limitMs === null ? undefined : setTimeout(() => end('limit'), limitMs);
      const onClosed = () => end('closed');
      closed.addEventListener('abort', onClosed, { once: true });
      const detach = () => {
        clearTimeout(timer);
        closed.removeEventListener('abort', onClosed);
      };
      item.hold = { settle, reply, detach, since: Date.now() };
      version += 1;
      log.write({ event: 'hold-start', thread: item.threadId, card: item.id });
      if (closed.aborted) end('closed');
    });
  }

  function noteHeard(threadId: number): void {
    if (heard.has(threadId)) return;
    heard.add(threadId);
    version += 1;
  }

  function clearWhere(board: Board, match: (item: Item) => boolean): boolean {
    const gone = board.items.filter(match);
    for (const item of gone) endHold(item, '', 'released');
    board.items = board.items.filter((item) => !gone.includes(item));
    if (gone.length > 0) version += 1;
    return gone.length > 0;
  }

  function setTurn(board: Board, turn: Board['turn']): void {
    if (board.turn === turn) return;
    board.turn = turn;
    version += 1;
  }

  // False when the Thread had this status already.
  function setStatus(threadId: number, status: ThreadStatus | null): boolean {
    if (store.threadById(threadId)?.status === status) return false;
    store.setThreadStatus(threadId, status);
    log.write({ event: 'status', thread: threadId, status });
    return true;
  }

  function settled(threadId: number, board: Board, before: number): boolean {
    return setStatus(threadId, board.items.length > 0 ? 'needs-me' : board.turn) || version !== before;
  }

  return {
    reset(threadId) {
      for (const item of boards.get(threadId)?.items ?? []) endHold(item, '', 'released');
      boards.delete(threadId);
      setStatus(threadId, null);
    },

    hook(threadId, report, closed) {
      const board = live(threadId);
      if (!board) return { changed: false };
      const before = version;
      noteHeard(threadId);
      const from = report.from?.id ?? null;
      board.strongest = strength.hook;
      if (report.tool) {
        const { id, key, ended } = report.tool;
        clearWhere(board, (item) => item.from === from && isAsk(item) && (item.callId !== id || ended));
        board.started = board.started.filter((call) => call.id !== id);
        if (!ended) board.started = [...board.started.slice(-31), { from, id, key }];
      }
      if (report.movedOn) clearWhere(board, (item) => item.from === from && isAsk(item));
      if (report.answered !== undefined) clearWhere(board, (item) => item.callId === report.answered);
      if (report.turn) {
        setTurn(board, report.turn);
        if (report.turn === 'working' && from === null) clearWhere(board, (item) => !isAsk(item));
      }
      if (report.error && !board.items.some((item) => !isAsk(item))) {
        open(threadId, board, { card: { kind: 'error', ...report.error, exited: false, restart: false }, subagent: null, from: null, callId: null });
      }
      let reply: Promise<string> | undefined;
      if (report.ask) {
        const { card, key, id, reply: replyOf, untimed } = report.ask;
        const callId = id ?? (key === undefined ? null : ([...board.started].reverse().find((call) => call.from === from && call.key === key)?.id ?? null));
        const known = callId === null ? undefined : board.items.find((item) => item.from === from && item.callId === callId && isAsk(item));
        const item = known ?? open(threadId, board, { card, subagent: report.from?.type ?? null, from, callId });
        if (replyOf) reply = holdItem(item, replyOf, closed, untimed ? null : options.holdMs);
      }
      return { changed: settled(threadId, board, before), ...(reply ? { reply } : {}) };
    },

    terminal(threadId, source, signal) {
      const board = live(threadId);
      if (!board) return false;
      const before = version;
      const rank = strength[source];
      const asks = signal === 'approval-request' || signal === 'question';
      const wasBlocked = board.blocked;
      if (source === 'osc') board.blocked = asks;
      const endsWait = signal === 'working' || signal === 'finished' || signal === 'idle';
      const cleared =
        endsWait && clearWhere(board, (item) => item.from === null && isAsk(item) && (!item.hold || (source === 'osc' && wasBlocked)));
      if (rank < board.strongest && !cleared) return settled(threadId, board, before);
      board.strongest = Math.max(rank, board.strongest);
      switch (signal) {
        case 'working':
          setTurn(board, 'working');
          clearWhere(board, (item) => !isAsk(item));
          break;
        case 'finished':
          setTurn(board, 'finished');
          break;
        case 'idle':
          setTurn(board, cleared ? null : board.turn === 'working' ? 'finished' : board.turn);
          break;
        case 'approval-request':
        case 'question':
          if (!board.items.some((item) => item.from === null && isAsk(item))) {
            const card: AskCard = signal === 'question' ? { kind: 'question', questions: [] } : { kind: 'approval', tool: '', detail: '' };
            open(threadId, board, { card, subagent: null, from: null, callId: null });
          }
          break;
        case 'stop-on-error':
          if (!board.items.some((item) => !isAsk(item))) {
            const card: ErrorCard = { kind: 'error', reason: 'The Agent reported an error.', text: '', exited: false, restart: false };
            open(threadId, board, { card, subagent: null, from: null, callId: null });
          }
          break;
      }
      return settled(threadId, board, before);
    },

    exited(threadId, exitCode) {
      const board = live(threadId);
      if (!board) return false;
      const before = version;
      const busy = board.turn === 'working' || board.items.some(isAsk);
      clearWhere(board, isAsk);
      const error = board.items.find((item) => !isAsk(item));
      if (error?.card.kind === 'error') {
        error.card = { ...error.card, exited: true };
        version += 1;
      } else if (busy) {
        const reason = exitCode === null ? 'The Agent stopped.' : `The Agent stopped with exit code ${exitCode}.`;
        open(threadId, board, { card: { kind: 'error', reason, text: '', exited: true, restart: false }, subagent: null, from: null, callId: null });
      }
      if (error || busy) setTurn(board, null);
      return settled(threadId, board, before);
    },

    answer(threadId, waitId, answer) {
      const board = boards.get(threadId);
      const item = board?.items.find((one) => one.id === waitId);
      if (!board || !item) return 'gone';
      if (!item.hold) return 'not-held';
      const before = version;
      endHold(item, item.hold.reply(answer), 'answer');
      board.items = board.items.filter((one) => one !== item);
      settled(threadId, board, before);
      return 'answered';
    },

    recover(running) {
      for (const thread of store.listThreads()) {
        if (thread.state !== 'running' || (thread.status !== 'working' && thread.status !== 'needs-me')) continue;
        const known = boards.get(thread.id);
        const board = newBoard(null);
        if (running(thread.id)) {
          if (thread.status === 'needs-me' && !known) {
            boards.set(thread.id, board);
            open(thread.id, board, { card: { kind: 'unknown' }, subagent: null, from: null, callId: null });
          }
          continue;
        }
        if (known?.items.some(({ card }) => card.kind === 'error' && card.exited)) continue;
        for (const item of known?.items ?? []) endHold(item, '', 'released');
        boards.set(thread.id, board);
        open(thread.id, board, { card: { kind: 'error', reason: restartReason, text: '', exited: true, restart: true }, subagent: null, from: null, callId: null });
        log.write({ event: 'thread-interrupted', thread: thread.id, status: thread.status });
        settled(thread.id, board, version);
      }
    },

    waits: () =>
      [...boards.values()]
        .flatMap((board) => board.items)
        .sort((a, b) => a.id - b.id)
        .map(({ id, threadId, card, subagent, hold }) => ({ id, threadId, card, subagent, held: hold !== null })),

    heardHooks: (threadId) => heard.has(threadId),
  };
}

export function oscSignal({ state, kind }: OscReport): AgentSignal {
  switch (state) {
    case 'working':
      return 'working';
    case 'done':
      return 'finished';
    case 'idle':
    case 'clear':
      return 'idle';
    case 'blocked':
      return kind === 'question' ? 'question' : 'approval-request';
    case 'error':
      return 'stop-on-error';
  }
}

// The seam between the core and one kind of Agent (ADR 0007). Only plain data crosses
// it, and the core never names a specific Agent: the modules folder holds every name.
import type { ChatBlock, ChatTurn, SlashCommand } from './chat.ts';

export type AgentLaunch = {
  sessionId: string;
  worktree: string;
  // The full path of the `primum` program. A hook entry runs it as
  // `<primum> hook <module id> <event>` and passes the hook input on stdin.
  primum: string;
  launchFolder: string;
};

// What one OSC 7501 report or terminal title says about the Agent's turn.
// `idle` ends a turn that was going (a finish) or a wait (no status).
export type AgentSignal = 'working' | 'finished' | 'idle' | 'approval-request' | 'question' | 'stop-on-error';

export type HookReport = {
  turn?: 'working' | 'finished';
  // The subagent it comes from, by the Agent's own id and type; none for the main session.
  from?: { id: string; type: string };
  // A tool call that starts or ends. `key` names the call by its tool and input, so an
  // `ask` with the same key belongs to it.
  tool?: { id: string; key: string; ended: boolean };
  // The Agent went on past every wait of `from`: a new prompt, a turn's end, a subagent's end.
  movedOn?: boolean;
  ask?: Ask;
  // The `ask.id` of an ask that was answered outside Primum.
  answered?: string;
  error?: { reason: string; text: string };
};

// An Agent names its asks by one of `key` and `id`, never both.
export type Ask = {
  card: AskCard;
  // The `tool.key` of the call it asks about.
  key?: string;
  // The Agent's own name for the ask: a second report with this id is the same card.
  id?: string;
  // Set when Primum waits for the answer: what goes back for each answer.
  reply?(answer: Answer): string;
  // A waiting hook call is held up to `holdLimitMs` in thread-status.ts. `untimed`: the
  // answer goes back through the Agent's own API, which takes it at any time, so the hold
  // has no time limit.
  untimed?: boolean;
};

// What a card shows. An empty `tool` or an empty `questions` list: only the Terminal view
// shows what the Agent asks.
export type AskCard =
  | { kind: 'approval'; tool: string; detail: string }
  | { kind: 'question'; questions: Question[] };

export type Question = {
  header: string;
  question: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
};

// The user's answer. `picks` holds, per question, the indexes of the chosen options.
export type Answer = { kind: 'allow' } | { kind: 'deny'; message?: string } | { kind: 'choose'; picks: number[][] };

// How to install a tool on each system Primum runs on: a command, which the Tool check shows
// with a Copy button and never runs, or the page with the steps where no one command does it.
export type InstallCommands = Readonly<Record<'win32' | 'darwin' | 'linux', string | { page: string }>>;

export function everyOs(command: string): InstallCommands {
  return { win32: command, darwin: command, linux: command };
}

export type AgentModule = {
  // The word after `primum thread new --agent`, stored on each Thread.
  id: string;
  displayName: string;
  // A program name that Primum looks up on the PATH, or an absolute path.
  command: string;
  install: InstallCommands;
  // What Primum changes on this machine for this Agent, in one sentence for the Tool check.
  machineChange?: string;
  env?: Readonly<Record<string, string>>;
  // Variables an Agent sets for the programs it runs. When Primum itself starts from
  // inside such an Agent (`marker` is set), they would leak into every Thread, so
  // Primum removes each one; a name that ends in `*` is a prefix.
  nestedEnv?: { marker: string; remove: readonly string[] };
  // Files that Primum writes into `launch.launchFolder` before each start and resume,
  // by file name, for an Agent that takes a long option from a file.
  launchFiles?(launch: AgentLaunch): Readonly<Record<string, string>>;
  startArgs(launch: AgentLaunch): string[];
  resumeArgs(launch: AgentLaunch): string[];
  // What one hook call says, from its event name and its input (parsed JSON, not yet
  // checked). A hook entry that can ask must let the hook run longer than Primum holds it
  // (`holdLimitMs` in thread-status.ts).
  hookReport?(event: string, input: unknown): HookReport | undefined;
  // A line a Thread shows until the first hook call of its Agent arrives, for an Agent that
  // skips Primum's hooks until the user trusts them.
  hookHint?: string;
  // What the terminal title says, for an Agent that sends neither hooks nor OSC 7501.
  titleSignal?(title: string): AgentSignal | undefined;
  // Draws the Chat view; a Thread whose module has none opens in the Terminal view.
  reader?: ChatReader;
  // The keys that type a prompt into the Agent's input, written in order with a short
  // pause between them. With none, Primum types the text, then Enter.
  promptKeys?(text: string): readonly string[];
  // The keys that answer a waiting Approval request with "No, do this instead" and the text.
  declineKeys?(text: string): readonly string[];
  // The Agent's own `/` commands, read with no model turn. Primum ends every process it
  // starts for this, also on an error.
  slashCommands?(run: AgentRun): Promise<SlashCommand[]>;
  // The `/` commands that open a menu only the terminal draws: `always`, or `bare` when
  // only the command with no argument does.
  menuCommands?: Readonly<Record<string, 'always' | 'bare'>>;
  // The oldest version Primum starts: it runs `<command> <args>` and reads the first
  // version number it prints. `update` is the command that updates the Agent.
  version?: { args: readonly string[]; minimum: string; update: string };
  // Runs before each start and each resume of this Agent's Threads, so it must leave the
  // same end state each time. It never throws.
  beforeStart?(setup: { home: string; primum: string }): AgentNotice | undefined;
  // For an Agent that reports through its own server rather than hooks: called once when
  // Primum starts, it watches that server for as long as Primum runs.
  watch?(context: AgentWatch): void;
};

// `changed`: `beforeStart` changed something of the user's, which the user hears about
// once; `hint`: it could not, and says why.
export type AgentNotice = { kind: 'changed' | 'hint'; text: string };

export type AgentWatch = {
  // The Threads of this Agent that run now.
  threads(): number[];
  // The running Thread of this Agent whose Thread worktree holds `folder`.
  threadAt(folder: string): number | undefined;
  report(threadId: number, report: HookReport, closed: AbortSignal): void;
  // The Agent's own id of the Thread's session, which `resumeArgs` gets as `sessionId`.
  sessionStarted(threadId: number, session: string): void;
  // `failed`: it could not connect, written once until it connects again.
  log(step: 'connected' | 'lost' | 'failed'): void;
};

// What one hook call does to the Chat view: a change to one turn (by the Agent's id of
// its prompt), or drift, a format this reader does not know, named by its kind only.
export type ReaderStep = { turn: string; change(blocks: readonly ChatBlock[]): ChatBlock[] } | { drift: string };

export type ChatReader = {
  // `undefined` when the hook says nothing about the Chat view.
  hook(event: string, input: unknown): ReaderStep | undefined;
  // Every turn in the Agent session's own record, oldest first: the backfill for what the
  // hooks missed, for example while the server was down.
  record?(launch: Pick<AgentLaunch, 'sessionId' | 'worktree'>): ChatTurn[] | { drift: string };
};

export type AgentRun = { program: string; cwd: string; env: Readonly<Record<string, string>> };

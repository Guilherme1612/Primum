import type { AgentModule } from './agent-module.ts';
import type { GitHostModule } from './git-host-module.ts';
import type { Confirm } from './git-rules.ts';
import type { Log, Result } from './log.ts';
import type { SettingsFile } from './settings.ts';
import type { Shells } from './shell.ts';
import type { Store } from './store.ts';
import type { TerminalHost } from './terminal-host.ts';
import type { StatusBoard } from './thread-status.ts';
import type { AgentVersions } from './agent-version.ts';
import type { Updates } from './update.ts';

// `undo`: the local step that `primum undo <undo>` takes back. `confirm`: the step asks
// first, and runs when the same call comes again with `--yes`. `notice`: a line of the text
// that the window also shows in a toast.
export type Outcome =
  | { result: 'ok'; text: string; undo?: number; notice?: string }
  | { result: Exclude<Result, 'ok'>; message: string; confirm?: Confirm };

// Thrown anywhere inside a Command, it ends the Command with this Outcome.
export class Stop extends Error {
  readonly outcome: Outcome;
  constructor(outcome: Outcome) {
    super('The step stopped.');
    this.outcome = outcome;
  }
}

export function refuse(message: string): never {
  throw new Stop({ result: 'refused', message });
}

export type Parsed<P> = { ok: true; params: P } | { ok: false; problem: string };

export type Caller = { kind: 'user' } | { kind: 'thread'; threadId: number };

export type Call = { cwd: string; caller: Caller };

export type Deps = {
  store: Store;
  log: Log;
  home: string;
  host: TerminalHost;
  modules: readonly AgentModule[];
  hosts: readonly GitHostModule[];
  statuses: StatusBoard;
  primum: string;
  settings: SettingsFile;
  shells: Shells;
  updates: Updates;
  agentVersions: AgentVersions;
};

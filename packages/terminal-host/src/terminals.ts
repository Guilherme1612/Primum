import { mkdirSync } from 'node:fs';
import { spawn, type IPty } from 'node-pty';
import { restrictToUser } from '@primum/server/home';
import type { Log } from '@primum/server/log';
import { outputFolder, readSavedOutput, savedOutputPath } from '@primum/server/saved-output';
import type { OscReport, TerminalSignal, TerminalSize, TerminalSpec, TerminalState } from '@primum/server/terminal-protocol';
import { oscScanner, probeReply } from './osc.ts';
import { openOutputFile, type OutputFile } from './output-file.ts';

export type TerminalEvent =
  | { kind: 'output'; data: string }
  | { kind: 'exit'; exitCode: number | null }
  | { kind: 'start' };

export type Listener = (event: TerminalEvent) => void;
export type SignalListener = (signal: TerminalSignal) => void;

type Terminal = {
  id: string;
  pty: IPty | undefined;
  exitCode: number | null;
  output: OutputFile;
  listeners: Set<Listener>;
  exited: Promise<void>;
  report: OscReport | null;
  title: string | null;
  // The last signal of each source that came while no one followed the signals.
  unsent: Map<'osc' | 'title', TerminalSignal>;
};

export type Terminals = {
  list(): TerminalState[];
  state(id: string): TerminalState | undefined;
  // Starts the terminal, or starts it again in place once its process is gone.
  start(id: string, spec: TerminalSpec): TerminalState | 'running';
  // Sends the saved output (and the exit, when the process is gone) to the listener,
  // then every event as it happens. Gives `undefined` when there is nothing to show.
  follow(id: string, listener: Listener): (() => void) | undefined;
  input(id: string, data: string): boolean;
  resize(id: string, size: TerminalSize): boolean;
  stop(id: string): Promise<TerminalState | undefined>;
  // Stops the terminal, closes its saved output and forgets it. The file stays.
  forget(id: string): Promise<void>;
  // Sends the last report and title of each running terminal that no one got yet, then
  // every change. A signal that someone got already is not sent again: it is old, and
  // would undo a newer status from a stronger source.
  followSignals(listener: SignalListener): () => void;
};

const stopWaitMs = 5_000;

export function openTerminals(home: string, log: Log): Terminals {
  const folder = outputFolder(home);
  mkdirSync(folder, { recursive: true });
  restrictToUser(folder);
  const terminals = new Map<string, Terminal>();
  const waiting = new Map<string, Set<Listener>>();
  const signalListeners = new Set<SignalListener>();
  const outputPath = (id: string) => savedOutputPath(home, id);

  const stateOf = (terminal: Terminal): TerminalState => ({
    id: terminal.id,
    running: terminal.pty !== undefined,
    exitCode: terminal.exitCode,
  });

  function emit(terminal: Terminal, event: TerminalEvent): void {
    for (const listener of terminal.listeners) listener(event);
  }

  function announce(terminal: Terminal, signal: Exclude<TerminalSignal, { source: 'exit' }>): void {
    if (signalListeners.size === 0) terminal.unsent.set(signal.source, signal);
    else terminal.unsent.delete(signal.source);
    for (const listener of signalListeners) listener(signal);
  }

  async function stop(id: string): Promise<TerminalState | undefined> {
    const terminal = terminals.get(id);
    if (!terminal) return undefined;
    if (terminal.pty) {
      terminal.pty.kill();
      await Promise.race([terminal.exited, new Promise((resolve) => setTimeout(resolve, stopWaitMs))]);
    }
    return stateOf(terminal);
  }

  return {
    list: () => [...terminals.values()].map(stateOf),
    state(id) {
      const terminal = terminals.get(id);
      return terminal && stateOf(terminal);
    },
    start(id, spec) {
      const known = terminals.get(id);
      if (known?.pty) return 'running';
      const pty = spawn(spec.file, spec.args, {
        name: 'xterm-256color',
        cols: spec.cols,
        rows: spec.rows,
        cwd: spec.cwd,
        env: spec.env,
        // The ConPTY that ships with node-pty. The one in Windows drops an OSC sequence
        // written to a program's input, so the answer to the OSC 7501 probe never
        // reached the Agent.
        useConptyDll: process.platform === 'win32',
      });
      let exited!: () => void;
      const followers = waiting.get(id);
      waiting.delete(id);
      const terminal: Terminal = known ?? {
        id,
        pty: undefined,
        exitCode: null,
        output: openOutputFile(outputPath(id)),
        listeners: followers ?? new Set(),
        exited: Promise.resolve(),
        report: null,
        title: null,
        unsent: new Map(),
      };
      terminal.pty = pty;
      terminal.exitCode = null;
      terminal.report = null;
      terminal.title = null;
      terminal.unsent.clear();
      const scan = oscScanner();
      terminal.exited = new Promise((resolve) => (exited = resolve));
      terminals.set(id, terminal);
      log.write({ event: 'terminal-start', terminal: id, pid: pty.pid });
      if (known || followers) emit(terminal, { kind: 'start' });

      // Read all the time, listener or not: a pseudo console that nobody drains blocks its program.
      pty.onData((data) => {
        terminal.output.write(data);
        emit(terminal, { kind: 'output', data });
        for (const event of scan(data)) {
          if (event.kind === 'probe') {
            pty.write(probeReply);
          } else if (event.kind === 'report') {
            const { state, kind } = event.report;
            if (state === terminal.report?.state && kind === terminal.report.kind) continue;
            terminal.report = event.report;
            announce(terminal, { terminal: id, source: 'osc', report: event.report });
          } else if (event.title !== terminal.title) {
            terminal.title = event.title;
            announce(terminal, { terminal: id, source: 'title', title: event.title });
          }
        }
      });
      pty.onExit(({ exitCode }) => {
        terminal.pty = undefined;
        terminal.exitCode = exitCode;
        log.write({ event: 'terminal-exit', terminal: id, exitCode });
        emit(terminal, { kind: 'exit', exitCode });
        for (const listener of signalListeners) listener({ terminal: id, source: 'exit', exitCode });
        exited();
      });
      return stateOf(terminal);
    },
    follow(id, listener) {
      const terminal = terminals.get(id);
      if (!terminal) {
        const saved = readSavedOutput(outputPath(id));
        if (saved === '') return undefined;
        listener({ kind: 'output', data: saved });
        listener({ kind: 'exit', exitCode: null });
        const followers = waiting.get(id) ?? new Set<Listener>();
        followers.add(listener);
        waiting.set(id, followers);
        return () => {
          followers.delete(listener);
          if (followers.size === 0 && waiting.get(id) === followers) waiting.delete(id);
        };
      }
      listener({ kind: 'output', data: terminal.output.read() });
      if (!terminal.pty) listener({ kind: 'exit', exitCode: terminal.exitCode });
      terminal.listeners.add(listener);
      return () => terminal.listeners.delete(listener);
    },
    input(id, data) {
      const pty = terminals.get(id)?.pty;
      pty?.write(data);
      return pty !== undefined;
    },
    resize(id, { cols, rows }) {
      const pty = terminals.get(id)?.pty;
      pty?.resize(cols, rows);
      return pty !== undefined;
    },
    stop,
    async forget(id) {
      const terminal = terminals.get(id);
      waiting.delete(id);
      if (!terminal) return;
      await stop(id);
      terminals.delete(id);
      terminal.listeners.clear();
      terminal.output.close();
      log.write({ event: 'terminal-forget', terminal: id });
    },
    followSignals(listener) {
      for (const terminal of terminals.values()) {
        if (terminal.pty) for (const unsent of terminal.unsent.values()) listener(unsent);
        terminal.unsent.clear();
      }
      signalListeners.add(listener);
      return () => signalListeners.delete(listener);
    },
  };
}

import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import type { TerminalKind } from '@primum/server/terminal-protocol';
import { Icon } from './icons.tsx';

// The Terminal view of a Thread's Agent, or its Thread shell (`kind: 'shell'`). An Agent
// terminal with no `onResume` is read-only: the saved output of an archived Thread.
export function TerminalView(props: { threadId: number; kind?: TerminalKind; onResume: (() => void) | null }) {
  const { threadId, kind = 'agent' } = props;
  const readOnly = kind === 'agent' && props.onResume === null;
  const box = useRef<HTMLDivElement>(null);
  const [exit, setExit] = useState<{ exitCode: number | null } | null>(null);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const terminal = new Terminal({
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
      fontSize: 13,
      scrollback: 10_000,
      cursorBlink: !readOnly,
      disableStdin: readOnly,
      theme: { background: '#0a0a0b', foreground: '#ececee', selectionBackground: '#3a4a6b' },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    fit.fit();
    terminal.focus();

    // The saved output can hold questions a terminal answers (for example its cursor
    // place). While it replays, the answers would reach the Agent as keys, so they drop.
    let replaying = false;
    let firstOutput = false;
    const sendSize = () => {
      if (!readOnly) window.primum.terminalResize(threadId, kind, terminal.cols, terminal.rows);
    };

    const close = window.primum.openTerminal(threadId, kind, (event) => {
      if (event.kind === 'reset') {
        terminal.reset();
        replaying = true;
        firstOutput = true;
        setExit(null);
        sendSize();
      } else if (event.kind === 'output') {
        if (firstOutput) {
          firstOutput = false;
          terminal.write(event.data, () => (replaying = false));
        } else {
          terminal.write(event.data);
        }
      } else if (event.kind === 'exit') {
        replaying = false;
        firstOutput = false;
        setExit({ exitCode: event.exitCode });
      } else {
        setExit(null);
        sendSize();
      }
    });
    const typed = terminal.onData((data) => {
      if (!replaying && !readOnly) window.primum.terminalInput(threadId, kind, data);
    });
    const resized = terminal.onResize(sendSize);
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(element);

    return () => {
      observer.disconnect();
      typed.dispose();
      resized.dispose();
      close();
      terminal.dispose();
    };
  }, [threadId, kind, readOnly]);

  return (
    <div className="term-wrap">
      <div className="term" ref={box} role="region" aria-label={kind === 'shell' ? 'Thread shell' : 'Terminal view'} />
      {exit && props.onResume && (
        <div className="term-exit" role="status">
          <span className="grow">
            The Agent stopped{exit.exitCode === null ? '' : ` (exit code ${exit.exitCode})`}.
          </span>
          <button className="btn" onClick={props.onResume}>
            <Icon name="play" size={13} /> Resume
          </button>
        </div>
      )}
    </div>
  );
}

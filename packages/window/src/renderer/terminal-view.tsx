import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { terminalIdOf, type TerminalRef } from '@primum/server/terminal-protocol';
import { Icon } from './icons.tsx';

// The Terminal view of a Thread's Agent, its Thread shell, or the sign-in terminal of a tool.
// An Agent terminal with no `onResume` is read-only: the saved output of an archived Thread.
// `exitText`: what a bar says once the program ends, with Resume when `onResume` is set.
export function TerminalView(props: { target: TerminalRef; onResume: (() => void) | null; exitText?: string }) {
  const { target } = props;
  const readOnly = target.kind === 'agent' && props.onResume === null;
  // It names the terminal, so a new `target` object for the same terminal keeps the view.
  const id = terminalIdOf(target);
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
      if (!readOnly) window.primum.terminalResize(target, terminal.cols, terminal.rows);
    };

    const close = window.primum.openTerminal(target, (event) => {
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
      if (!replaying && !readOnly) window.primum.terminalInput(target, data);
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
  }, [id, readOnly]);

  return (
    <div className="term-wrap">
      <div className="term" ref={box} role="region" aria-label={regionName(target)} />
      {exit && props.exitText !== undefined && (
        <div className="term-exit" role="status">
          <span className="grow">
            {props.exitText}
            {exit.exitCode === null ? '' : ` (exit code ${exit.exitCode})`}.
          </span>
          {props.onResume && (
            <button className="btn" onClick={props.onResume}>
              <Icon name="play" size={13} /> Resume
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function regionName(target: TerminalRef): string {
  if (target.kind === 'sign-in') return `Sign-in terminal of ${target.tool}`;
  return target.kind === 'shell' ? 'Thread shell' : 'Terminal view';
}

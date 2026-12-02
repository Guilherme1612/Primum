import { useEffect, useState, type KeyboardEvent } from 'react';
import type { CommandInfo } from '@primum/server/commands-view';
import type { Confirm } from '@primum/server/git-rules';
import type { SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import { closeOnEscape } from './keys.ts';
import { Modal } from './modal.tsx';
import { isMac } from './needs-me.tsx';
import { confirmed, StepDialog } from './step-dialog.tsx';

// A page or an action only the window has, such as the folder dialog of Add project.
export type PaletteAction = { label: string; hint: string; act(): void };

export const paletteShortcut = isMac ? 'Cmd+K' : 'Ctrl+K';

// Ctrl+K (Cmd+K on macOS) opens the command palette. The capture phase comes before the
// terminal, which would type the key into the Agent.
export function usePaletteKey(open: () => void): void {
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent) => {
      if (!(isMac ? event.metaKey : event.ctrlKey) || event.code !== 'KeyK' || event.shiftKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      open();
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [open]);
}

type Item = { key: string; label: string; hint: string; action?: PaletteAction; command?: CommandInfo };
type Reply = { text: string; failed: boolean };

// Lists the pages, the window's own actions, and every entry of the server's command table.
// A Command that takes arguments gets an argument line, prefilled with the open Thread or
// its Project; the reply shows here, and a step that asks first shows its Dialog.
export function CommandPalette(props: { actions: PaletteAction[]; thread: SnapshotThread | undefined; project: SnapshotProject | undefined; onClose(): void }) {
  const [commands, setCommands] = useState<CommandInfo[] | { problem: string } | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [picked, setPicked] = useState<CommandInfo | null>(null);
  const [argLine, setArgLine] = useState('');
  const [reply, setReply] = useState<Reply | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ argv: string[]; confirm: Confirm } | null>(null);
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);

  useEffect(() => {
    let current = true;
    void window.primum.commands().then((list) => current && setCommands(list));
    return () => {
      current = false;
    };
  }, []);

  const items: Item[] = [
    ...props.actions.map((action) => ({ key: `action:${action.label}`, label: action.label, hint: action.hint, action })),
    ...(Array.isArray(commands) ? commands : []).map((command) => {
      const label = `primum ${command.words.join(' ')}`;
      return { key: label, label, hint: command.summary, command };
    }),
  ];
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  const matches = items.filter((item) => words.every((word) => `${item.label} ${item.hint}`.toLowerCase().includes(word)));
  const at = Math.min(active, matches.length - 1);

  async function run(argv: string[]) {
    setBusy(true);
    const answer = await window.primum.run(argv);
    setBusy(false);
    if (answer.confirm) {
      setAsking({ argv, confirm: answer.confirm });
      return;
    }
    setAsking(null);
    const failed = answer.exitCode !== 0;
    setReply({ text: (failed ? answer.stderr : answer.stdout).trim() || (failed ? 'It failed.' : 'Done.'), failed });
  }

  function pick(item: Item) {
    if (item.action) {
      props.onClose();
      item.action.act();
      return;
    }
    const command = item.command;
    if (!command) return;
    setPicked(command);
    setReply(null);
    if (command.args === '') void run(command.words);
    else setArgLine(prefill(command.args, props.thread, props.project));
  }

  function runPicked() {
    if (!picked || busy) return;
    const args = splitArgs(argLine);
    if (args === null) setReply({ text: 'A quote is not closed.', failed: true });
    else void run([...picked.words, ...args]);
  }

  function onListKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(Math.max(0, Math.min(matches.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1))));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = matches[at];
      if (item) pick(item);
    }
  }

  if (asking) {
    return (
      <StepDialog
        confirm={asking.confirm}
        busy={busy}
        onClose={() => setAsking(null)}
        onConfirm={() => void run(confirmed(asking.argv, asking.confirm))}
      />
    );
  }

  return (
    <Modal label="Command palette" size="quick" onClose={props.onClose}>
      {picked === null ? (
        <>
          <input
            className="quick-input"
            aria-label="Command"
            placeholder="Type a command or a page"
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onListKey}
          />
          <ul className="quick-list" role="listbox" aria-label="Commands">
            {commands !== null && 'problem' in commands && <li className="empty-row">{commands.problem}</li>}
            {matches.length === 0 && <li className="empty-row">No command matches.</li>}
            {matches.map((item, index) => (
              <li
                key={item.key}
                role="option"
                aria-selected={index === at}
                className={index === at ? 'quick-row on' : 'quick-row'}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(item)}
              >
                <span className={item.command ? 'mono' : undefined}>{item.label}</span>
                <small className="faint">{item.hint}</small>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <div className="pal-head">
            <span className="mono">primum {picked.words.join(' ')}</span>
            {picked.args !== '' && <small className="faint mono">{picked.args}</small>}
          </div>
          {picked.args !== '' && (
            <input
              className="quick-input mono"
              aria-label="Arguments"
              placeholder={picked.args}
              autoFocus
              value={argLine}
              onChange={(event) => setArgLine(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                runPicked();
              }}
            />
          )}
          {busy && (
            <div className="pal-out">
              <span className="spin" />
            </div>
          )}
          {!busy && reply && (
            <pre className={reply.failed ? 'pal-out mono fail' : 'pal-out mono'} role={reply.failed ? 'alert' : 'status'} aria-label="Reply">
              {reply.text}
            </pre>
          )}
          <div className="pal-foot faint">
            {picked.args === '' ? 'Esc closes.' : 'Enter runs it; quote an argument that holds a space. Esc closes.'}
          </div>
        </>
      )}
    </Modal>
  );
}

// The open Thread or its Project, when the arguments start with one.
function prefill(args: string, thread: SnapshotThread | undefined, project: SnapshotProject | undefined): string {
  if (thread && thread.state !== 'archived' && /^\[?<thread>/.test(args)) return `${thread.id} `;
  if (project && args.startsWith('<project>')) return `${/\s/.test(project.name) ? `"${project.name}"` : project.name} `;
  return '';
}

// Splits an argument line at spaces; double quotes keep one argument together, and `""` is
// an empty one. Null when a quote is not closed.
export function splitArgs(line: string): string[] | null {
  const args: string[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  for (const letter of line) {
    if (letter === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(letter)) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += letter;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) args.push(current);
  return args;
}

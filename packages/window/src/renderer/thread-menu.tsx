import { useEffect } from 'react';
import type { SnapshotThread } from '@primum/server/snapshot';
import { Icon } from './icons.tsx';
import { closeOnEscape } from './keys.ts';

export type ThreadMenuAt = { thread: SnapshotThread; left: number; top: number };

// The actions of a live Thread, from a right-click on its sidebar row or its head's button.
export function ThreadMenu(props: { at: ThreadMenuAt; onClose(): void; onRename(): void; onRun(argv: string[]): void }) {
  const { thread, top } = props.at;
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const id = String(thread.id);
  // The menu is 248 pixels wide; it stays inside the window.
  const left = Math.max(8, Math.min(props.at.left, window.innerWidth - 256));
  return (
    <>
      <div className="pop-back" onClick={props.onClose} onContextMenu={props.onClose} />
      <div className="menu" role="menu" aria-label={`${thread.title} actions`} style={{ left, top }}>
        <div className="mhead">
          <b>{thread.title}</b>
          <small>{thread.branch}</small>
        </div>
        <button role="menuitem" className="mi" autoFocus onClick={props.onRename}>
          <Icon name="pencil" size={14} /> Rename…
        </button>
        <button role="menuitem" className="mi" onClick={() => props.onRun(['thread', 'pin', id, ...(thread.pinned ? ['--off'] : [])])}>
          <Icon name="pin" size={14} /> {thread.pinned ? 'Unpin' : 'Pin'}
        </button>
        <button role="menuitem" className="mi" title="Your own shell in the Thread worktree" onClick={() => props.onRun(['shell', 'open', id])}>
          <Icon name="terminal" size={14} /> Open Thread shell
        </button>
      </div>
    </>
  );
}

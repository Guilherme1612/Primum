import { useEffect, useState } from 'react';
import type { Confirm } from '@primum/server/git-rules';
import type { SnapshotAgent, SnapshotThread } from '@primum/server/snapshot';
import { ChatView, useChatTurns } from './chat-view.tsx';
import { Icon } from './icons.tsx';
import { closeOnEscape } from './keys.ts';
import { TerminalView } from './terminal-view.tsx';

export function ArchivedPane(props: { thread: SnapshotThread; agent: SnapshotAgent | undefined }) {
  const { thread } = props;
  const chat = props.agent?.chat === true && thread.readerDrift === null;
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const shown = chat ? view : 'terminal';
  const turns = useChatTurns(thread.id, thread.chatVersion, chat);

  return (
    <div className="thread-pane">
      <header className="thread-head">
        <h2 className="grow">{thread.title}</h2>
        <span className="chip">
          <Icon name="archive" size={13} /> Archived
        </span>
        {chat && (
          <div className="seg" role="group" aria-label="View">
            <button className={shown === 'chat' ? 'on' : ''} aria-pressed={shown === 'chat'} onClick={() => setView('chat')}>
              Chat
            </button>
            <button className={shown === 'terminal' ? 'on' : ''} aria-pressed={shown === 'terminal'} onClick={() => setView('terminal')}>
              Terminal
            </button>
          </div>
        )}
      </header>
      <dl className="record" aria-label="Thread record">
        <dt>Agent</dt>
        <dd>{props.agent?.displayName ?? thread.agent}</dd>
        <dt>Branch</dt>
        <dd className="mono">{thread.branch}</dd>
        <dt>Base</dt>
        <dd className="mono">{thread.baseBranch}</dd>
        <dt>Started on</dt>
        <dd>{shortDate(thread.createdAt)}</dd>
        <dt>Archived on</dt>
        <dd>{thread.archivedAt === null ? '-' : shortDate(thread.archivedAt)}</dd>
      </dl>
      {shown === 'chat' ? (
        <div className="conv">
          <ChatView turns={turns}>{turns.length === 0 && <div className="chat-empty">No messages were saved.</div>}</ChatView>
        </div>
      ) : (
        <TerminalView threadId={thread.id} onResume={null} />
      )}
    </div>
  );
}

function shortDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function ArchiveDialog(props: { thread: SnapshotThread; confirm: Confirm; onClose(): void }) {
  const { thread, confirm, onClose } = props;
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => closeOnEscape(onClose), [onClose]);

  async function answer(option: string[]) {
    setBusy(true);
    const reply = await window.primum.run(['thread', 'archive', String(thread.id), ...option]);
    setBusy(false);
    if (reply.exitCode === 0) onClose();
    else setRefusal(reply.stderr.trim());
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal wide" role="dialog" aria-label={confirm.step}>
        <div className="modal-head">
          <h2>{confirm.step}</h2>
        </div>
        <div className="modal-body">
          <p>The Thread worktree has uncommitted changes. Commit them, discard them, or keep the Thread live.</p>
          {confirm.lost !== null && (
            <div className="lost" role="note" aria-label="What is lost">
              <Icon name="warn" size={13} /> <span>Discard loses: {confirm.lost}</span>
            </div>
          )}
          <label className="field">
            <span>Commit message</span>
            <input value={message} placeholder={`Commit on ${thread.branch}`} onChange={(event) => setMessage(event.target.value)} />
          </label>
          {refusal && (
            <p className="refusal" role="alert">
              {refusal}
            </p>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" autoFocus disabled={busy} onClick={() => void answer(['--keep'])}>
            Keep the worktree
          </button>
          <span className="grow" />
          <button type="button" className="btn danger" disabled={busy} onClick={() => void answer(['--discard'])}>
            Discard and archive
          </button>
          <button type="button" className="btn primary" disabled={busy || message.trim() === ''} onClick={() => void answer(['--commit', message.trim()])}>
            Commit and archive
          </button>
        </div>
      </div>
    </div>
  );
}

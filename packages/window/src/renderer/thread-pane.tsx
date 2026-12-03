import { useEffect, useRef, useState } from 'react';
import type { Confirm } from '@primum/server/git-rules';
import type { Snapshot, SnapshotAgent, SnapshotThread } from '@primum/server/snapshot';
import type { CliReply } from '../api.ts';
import { ArchiveDialog } from './archive.tsx';
import { ChatView, PromptBox, useChatTurns } from './chat-view.tsx';
import { Icon } from './icons.tsx';
import { NeedsMeCards, type Wait } from './needs-me.tsx';
import { TerminalView } from './terminal-view.tsx';

export function ThreadPane(props: {
  thread: SnapshotThread;
  agent: SnapshotAgent | undefined;
  promptBox: Snapshot['promptBox'];
  waits: Wait[];
  run(argv: string[]): Promise<CliReply>;
  onMenu(button: HTMLElement): void;
}) {
  const { thread } = props;
  const id = String(thread.id);
  const chat = props.agent?.chat === true && thread.readerDrift === null;
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const shown = chat ? view : 'terminal';
  const turns = useChatTurns(thread.id, thread.chatVersion, chat);
  const [archiving, setArchiving] = useState<Confirm | null>(null);
  const { run } = props;

  const interrupted = thread.state === 'running' && props.waits.some((wait) => wait.card.kind === 'error' && wait.card.restart);
  const resumed = useRef(false);
  useEffect(() => {
    if (!interrupted || resumed.current) return;
    resumed.current = true;
    void run(['thread', 'resume', id]);
  }, [interrupted, run, id]);

  async function archive() {
    const reply = await run(['thread', 'archive', id]);
    if (reply.confirm) setArchiving(reply.confirm);
  }

  useEffect(() => {
    if (!chat) return;
    // The capture phase comes before the terminal, which would type the key into the Agent.
    const listener = (event: globalThis.KeyboardEvent) => {
      if (!event.ctrlKey || event.code !== 'Backquote') return;
      event.preventDefault();
      event.stopPropagation();
      setView((current) => (current === 'chat' ? 'terminal' : 'chat'));
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [chat]);

  return (
    <div className="thread-pane">
      <header className="thread-head">
        <h2 className="grow">{thread.title}</h2>
        <span className="chip" title="Branch">
          <Icon name="branch" size={13} /> {thread.branch}
        </span>
        <span className="chip faint">{props.agent?.displayName ?? thread.agent}</span>
        {chat && (
          <div className="seg" role="group" aria-label="View" title="Ctrl+` switches the view">
            <button className={shown === 'chat' ? 'on' : ''} aria-pressed={shown === 'chat'} onClick={() => setView('chat')}>
              Chat
            </button>
            <button className={shown === 'terminal' ? 'on' : ''} aria-pressed={shown === 'terminal'} onClick={() => setView('terminal')}>
              Terminal
            </button>
          </div>
        )}
        {thread.state === 'running' ? (
          <button className="btn" onClick={() => void props.run(['thread', 'stop', id])}>
            <Icon name="stop" size={12} /> Stop
          </button>
        ) : (
          <button className="btn" onClick={() => void props.run(['thread', 'resume', id])}>
            <Icon name="play" size={12} /> Resume
          </button>
        )}
        <button className="btn" title="Stop the Agent and remove the Thread worktree; the branch stays" onClick={() => void archive()}>
          <Icon name="archive" size={12} /> Archive
        </button>
        <button className="iconbtn" aria-label="Thread actions" aria-haspopup="menu" title="Rename, pin, Thread shell" onClick={(event) => props.onMenu(event.currentTarget)}>
          <Icon name="dots" size={16} />
        </button>
      </header>
      {archiving && <ArchiveDialog thread={thread} confirm={archiving} onClose={() => setArchiving(null)} />}
      {props.agent?.chat === true && thread.readerDrift !== null && (
        <div className="banner" role="status">
          <Icon name="warn" size={13} /> The Chat view is off for this Thread: Primum does not know the {thread.readerDrift} format of this
          Agent version. The Terminal view shows everything.
        </div>
      )}
      {shown === 'chat' ? (
        <div className="conv">
          <ChatView turns={turns}>
            {props.waits.length > 0 && <NeedsMeCards threadId={thread.id} waits={props.waits} run={props.run} onTerminal={() => setView('terminal')} />}
          </ChatView>
          <PromptBox threadId={thread.id} kind={props.promptBox} run={props.run} onTerminal={() => setView('terminal')} />
        </div>
      ) : (
        <>
          {props.agent?.hookHint && thread.state === 'running' && !thread.hooks && (
            <div className="banner" role="status">
              <Icon name="warn" size={13} /> {props.agent.hookHint}
            </div>
          )}
          {!chat && props.waits.length > 0 && (
            <div className="needs-strip" role="region" aria-label="Needs me">
              <NeedsMeCards threadId={thread.id} waits={props.waits} run={props.run} />
            </div>
          )}
          <TerminalView target={{ kind: 'agent', threadId: thread.id }} onResume={() => void props.run(['thread', 'resume', id])} exitText="The Agent stopped" />
        </>
      )}
      {thread.shell && (
        <div className="shell-pane">
          <div className="shell-head">
            <Icon name="terminal" size={13} /> Thread shell
            <span className="faint">in the Thread worktree. Type exit to close it.</span>
          </div>
          <TerminalView target={{ kind: 'shell', threadId: thread.id }} onResume={null} />
        </div>
      )}
    </div>
  );
}

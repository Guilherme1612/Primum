import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ChatBlock, SlashCommand, SlashList, StoredTurn } from '@primum/server/chat';
import type { CliReply } from '../api.ts';
import { Icon } from './icons.tsx';

export function useChatTurns(threadId: number, chatVersion: number, enabled: boolean): StoredTurn[] {
  const [turns, setTurns] = useState<StoredTurn[]>([]);
  const seen = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled || (seen.current !== null && chatVersion <= seen.current)) return;
    let live = true;
    void window.primum.chat(threadId, seen.current ?? 0).then((page) => {
      if (!live || !page) return;
      seen.current = Math.max(seen.current ?? 0, page.version);
      setTurns((old) => merged(old, page.turns));
    });
    return () => {
      live = false;
    };
  }, [threadId, chatVersion, enabled]);
  return turns;
}

function merged(old: readonly StoredTurn[], changed: readonly StoredTurn[]): StoredTurn[] {
  const byId = new Map(old.map((turn) => [turn.id, turn]));
  for (const turn of changed) {
    const known = byId.get(turn.id);
    if (!known || known.version < turn.version) byId.set(turn.id, turn);
  }
  return [...byId.values()].sort((a, b) => a.position - b.position);
}

export function ChatView(props: { turns: StoredTurn[]; children?: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  const atEnd = useRef(true);

  useLayoutEffect(() => {
    const element = box.current;
    if (element && atEnd.current) element.scrollTop = element.scrollHeight;
  }, [props.turns, props.children]);

  return (
    <section
      className="blocks"
      ref={box}
      aria-label="Chat view"
      onScroll={(event) => {
        const element = event.currentTarget;
        atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
      }}
    >
      {props.turns.length === 0 && !props.children && <div className="chat-empty">No messages yet. Write to the Agent below.</div>}
      {props.turns.map((turn) => (
        <div className="turn" key={turn.id}>
          {turn.blocks.map((block, index) => (
            <Block key={'id' in block ? block.id : `${block.kind}-${index}`} block={block} />
          ))}
        </div>
      ))}
      {props.children}
    </section>
  );
}

function Block({ block }: { block: ChatBlock }) {
  switch (block.kind) {
    case 'user':
      return (
        <div className="blk user">
          <div className="blk-h">
            <span className="who">You</span>
          </div>
          <div className="blk-b">{block.text}</div>
        </div>
      );
    case 'text':
      return (
        <div className="blk agentb">
          <div className="blk-b">{block.parts.join('')}</div>
        </div>
      );
    case 'command':
      return (
        <div className={`blk cmd ${block.output === null ? 'run' : block.failed ? 'fail' : 'ok'}`}>
          <div className="blk-h">
            <span className="prompt">$</span>
            <span className="cmdline mono grow">{block.command}</span>
            {block.output === null ? <span className="spin" aria-label="Running" /> : block.failed ? <span className="exit">failed</span> : null}
          </div>
          {block.output !== null && block.output !== '' && <pre className="blk-out mono">{block.output}</pre>}
        </div>
      );
    case 'edit':
      return (
        <div className={`blk edit${block.failed ? ' fail' : ''}`}>
          <Icon name="pencil" size={13} />
          <span>{block.done ? (block.failed ? 'Edit failed' : 'Edited') : 'Editing'}</span>
          <span className="mono grow">{block.path}</span>
          <span className="adds">+{block.added}</span>
          <span className="dels">−{block.removed}</span>
        </div>
      );
    case 'tool':
      return (
        <div className={`blk event${block.failed ? ' fail' : ''}`}>
          {block.done ? <Icon name="check" size={12} /> : <span className="spin" aria-label="Running" />}
          <b>{block.name}</b>
          <span className="mono grow">{block.detail}</span>
        </div>
      );
    case 'turn-end':
      return <hr className="turn-end" aria-label="Turn end" />;
  }
}

export function PromptBox(props: {
  threadId: number;
  kind: 'dock' | 'line';
  run(argv: string[]): Promise<CliReply>;
  onTerminal(): void;
}) {
  const { threadId } = props;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [list, setList] = useState<SlashList | { problem: string } | null>(null);
  const [pick, setPick] = useState(0);
  const asked = useRef(false);

  const slashWord = /^\/(\S*)$/.exec(text)?.[1];
  const commands = list && 'commands' in list ? list.commands : [];
  const matches = slashWord === undefined ? [] : commands.filter((command) => command.name.startsWith(slashWord)).slice(0, 50);
  const menuOpen = slashWord !== undefined && (list === null || 'problem' in list || matches.length > 0);

  useEffect(() => {
    if (slashWord === undefined || asked.current) return;
    asked.current = true;
    void window.primum.slashCommands(threadId).then((got) => {
      setList(got);
      // A failed load is not the answer: the next `/` asks again.
      if ('problem' in got) asked.current = false;
    });
  }, [slashWord, threadId]);

  async function send(value: string) {
    if (value.trim() === '' || busy) return;
    const terminalOnly = value.startsWith('/') && needsTerminal(value, list);
    setBusy(true);
    const reply = await props.run(['thread', 'send', String(threadId), value]);
    setBusy(false);
    if (reply.exitCode !== 0) return;
    setText('');
    setPick(0);
    if (terminalOnly) props.onTerminal();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const chosen: SlashCommand | undefined = matches[Math.min(pick, matches.length - 1)];
    if (menuOpen && chosen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setPick((pick + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
    } else if (menuOpen && chosen && event.key === 'Tab') {
      event.preventDefault();
      setText(`/${chosen.name} `);
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(menuOpen && chosen ? `/${chosen.name}` : text);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (menuOpen) setText('');
      else window.primum.terminalInput({ kind: 'agent', threadId }, '\x1b');
    }
  }

  const lines = Math.min(6, text.split('\n').length);
  const box = (
    <textarea
      aria-label="Prompt"
      rows={lines}
      value={text}
      placeholder={props.kind === 'dock' ? 'Write to the Agent…' : 'Write to the Agent, / for its commands'}
      onChange={(event) => {
        setText(event.target.value);
        setPick(0);
      }}
      onKeyDown={onKeyDown}
    />
  );
  const sendButton = (
    <button type="submit" className="iconbtn send" aria-label="Send" disabled={busy || text.trim() === ''}>
      {busy ? <span className="spin" /> : <Icon name="arrowUp" size={14} />}
    </button>
  );

  return (
    <form
      className={props.kind === 'dock' ? `c-dock${text === '' ? '' : ' has-text'}` : 'c-line'}
      aria-label={props.kind === 'dock' ? 'Dock' : 'Line'}
      onSubmit={(event) => {
        event.preventDefault();
        void send(text);
      }}
    >
      {menuOpen && (
        <div className="slash" role="listbox" aria-label="Commands">
          {list === null && <div className="sl-h">Reading the Agent's commands…</div>}
          {list && 'problem' in list && <div className="sl-h">No command list: {list.problem}</div>}
          {matches.map((command, index) => (
            <div
              key={command.name}
              role="option"
              aria-selected={index === Math.min(pick, matches.length - 1)}
              className={index === Math.min(pick, matches.length - 1) ? 'sl-row on' : 'sl-row'}
              onMouseDown={(event) => {
                event.preventDefault();
                setText(`/${command.name} `);
              }}
            >
              <span className="mono">/{command.name}</span>
              <span className="grow faint">{command.description}</span>
            </div>
          ))}
        </div>
      )}
      {props.kind === 'line' ? (
        <div className="cl-in">
          <span className="prompt">›</span>
          {box}
          {sendButton}
        </div>
      ) : (
        <>
          {box}
          {sendButton}
        </>
      )}
    </form>
  );
}

function needsTerminal(value: string, list: SlashList | { problem: string } | null): boolean {
  const [word = '', ...rest] = value.slice(1).split(/\s+/);
  if (!list || 'problem' in list) return true;
  if (!list.commands.some((command) => command.name === word)) return true;
  const menu = Object.hasOwn(list.menu, word) ? list.menu[word] : undefined;
  return menu === 'always' || (menu === 'bare' && rest.join('').trim() === '');
}

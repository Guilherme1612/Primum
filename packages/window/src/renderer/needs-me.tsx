import { useState } from 'react';
import type { Snapshot } from '@primum/server/snapshot';
import type { CliReply } from '../api.ts';
import { Icon } from './icons.tsx';

export type Wait = Snapshot['waits'][number];
type QuestionCard = Extract<Wait['card'], { kind: 'question' }>;

export function longestWaiting(snapshot: Snapshot | null): number | undefined {
  const needing = new Set(snapshot?.threads.filter((thread) => thread.status === 'needs-me').map((thread) => thread.id));
  return snapshot?.waits.find((wait) => needing.has(wait.threadId))?.threadId;
}

export function NeedsMeCount(props: { snapshot: Snapshot | null; onOpen(threadId: number): void }) {
  const count = props.snapshot?.threads.filter((thread) => thread.status === 'needs-me').length ?? 0;
  const first = longestWaiting(props.snapshot);
  if (count === 0) return null;
  return (
    <button
      className="needs-count"
      title={`Open the Thread that waited longest (${shortcutName})`}
      onClick={() => first !== undefined && props.onOpen(first)}
    >
      <Icon name="warn" size={13} /> {count} {count === 1 ? 'needs' : 'need'} you
    </button>
  );
}

export const isMac = navigator.userAgent.includes('Mac');
const shortcutName = isMac ? 'Cmd+J' : 'Ctrl+J';

export function NeedsMeCards(props: { threadId: number; waits: Wait[]; run(argv: string[]): Promise<CliReply>; onTerminal(): void }) {
  return props.waits.map((wait) => <Card key={wait.id} wait={wait} threadId={props.threadId} run={props.run} onTerminal={props.onTerminal} />);
}

function Card(props: { wait: Wait; threadId: number; run(argv: string[]): Promise<CliReply>; onTerminal(): void }) {
  const { wait, threadId } = props;
  const [busy, setBusy] = useState(false);
  const id = String(threadId);

  async function runBusy(argv: string[]) {
    setBusy(true);
    try {
      await props.run(argv);
    } finally {
      setBusy(false);
    }
  }
  const answer = (choice: string[]) => runBusy(['thread', 'answer', id, ...choice, '--card', String(wait.id)]);

  const toTerminal = (
    <button className="btn sm" onClick={props.onTerminal}>
      Answer in the Terminal view
    </button>
  );
  const who = wait.subagent === null ? 'The Agent' : `A subagent${wait.subagent ? ` (${wait.subagent})` : ''}`;
  const { card } = wait;

  if (card.kind === 'error') {
    return (
      <div className="blk ask" role="group" aria-label="Stop on error">
        <div className="ask-top">
          <Icon name="warn" size={15} />
          <b>{card.reason}</b>
        </div>
        {card.text !== '' && <div className="ask-text">{card.text}</div>}
        <div className="ask-foot">
          <span className="hint grow">{card.exited ? 'The Agent stopped.' : 'The Agent waits in its terminal.'}</span>
          <button className="btn sm" onClick={props.onTerminal}>
            Open Terminal view
          </button>
          <button className="btn sm primary" disabled={busy} onClick={() => void runBusy(['thread', 'resume', id])}>
            Resume
          </button>
        </div>
      </div>
    );
  }

  if (card.kind === 'approval') {
    const known = card.tool !== '';
    return (
      <div className="blk ask" role="group" aria-label="Approval request">
        <div className="ask-top">
          <Icon name="warn" size={15} />
          <b>{known ? `${who} asks to use ${card.tool}` : `${who} asks for approval`}</b>
        </div>
        {card.detail !== '' && <pre className="ask-detail mono">{card.detail}</pre>}
        <div className="ask-foot">
          {wait.held ? (
            <>
              <span className="hint grow">Or write "No, do this instead" in the Prompt box.</span>
              <button className="btn sm" disabled={busy} onClick={() => void answer(['deny'])}>
                Deny
              </button>
              <button className="btn sm primary" disabled={busy} onClick={() => void answer(['allow'])}>
                Allow
              </button>
            </>
          ) : (
            <>
              <span className="hint grow">It asks in its terminal now.</span>
              {toTerminal}
            </>
          )}
        </div>
      </div>
    );
  }

  const inTerminal = (label: string, title: string) => (
    <div className="blk ask" role="group" aria-label={label}>
      <div className="ask-top">
        <Icon name="warn" size={15} />
        <b>{title}</b>
      </div>
      <div className="ask-foot">
        <span className="hint grow">It asks in its terminal now.</span>
        {toTerminal}
      </div>
    </div>
  );
  if (card.kind === 'unknown') return inTerminal('Needs me', `${who} waits for your answer`);
  if (wait.held && card.questions.length > 0) return <QuestionForm card={card} who={who} busy={busy} onAnswer={(choice) => void answer(choice)} />;
  return inTerminal('Question', `${who} asks a question`);
}

function QuestionForm(props: { card: QuestionCard; who: string; busy: boolean; onAnswer(choice: string[]): void }) {
  const { questions } = props.card;
  const oneClick = questions.length === 1 && questions[0]?.multiSelect === false;
  const [picks, setPicks] = useState<number[][]>(() => questions.map(() => []));
  const complete = picks.every((list, index) => (questions[index]?.multiSelect ? list.length > 0 : list.length === 1));

  function pick(question: number, option: number) {
    if (oneClick) return props.onAnswer([String(option + 1)]);
    setPicks((old) =>
      old.map((list, index) => {
        if (index !== question) return list;
        if (!questions[index]?.multiSelect) return [option];
        return list.includes(option) ? list.filter((one) => one !== option) : [...list, option].sort((a, b) => a - b);
      }),
    );
  }

  return (
    <div className="blk ask" role="group" aria-label="Question">
      <div className="ask-top">
        <Icon name="warn" size={15} />
        <b>{props.who} asks</b>
      </div>
      {questions.map((question, index) => (
        <div className="ask-q" key={index} role="group" aria-label={question.header || question.question}>
          <div className="ask-qtext">{question.question}</div>
          <div className="ask-opts">
            {question.options.map((option, optionIndex) => (
              <button
                key={optionIndex}
                className={picks[index]?.includes(optionIndex) ? 'ask-opt on' : 'ask-opt'}
                aria-pressed={oneClick ? undefined : (picks[index]?.includes(optionIndex) ?? false)}
                disabled={props.busy}
                title={option.description}
                onClick={() => pick(index, optionIndex)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="ask-foot">
        <span className="hint grow">{oneClick ? 'Pick one.' : 'Pick, then send.'}</span>
        <button className="btn sm" disabled={props.busy} onClick={() => props.onAnswer(['deny'])}>
          Decline
        </button>
        {!oneClick && (
          <button className="btn sm primary" disabled={props.busy || !complete} onClick={() => props.onAnswer(picks.map((list) => list.map((one) => one + 1).join(',')))}>
            Send
          </button>
        )}
      </div>
    </div>
  );
}

import type { Answer } from './agent-module.ts';
import type { Deps, Outcome, Parsed } from './outcome.ts';
import { readOptions } from './thread.ts';
import { textProblem, typeKeys } from './thread-send.ts';
import type { Card } from './thread-status.ts';

// `primum thread answer <thread> (allow | deny [--message <text>] | <option>...) [--card <card>]`:
// answers a Thread's oldest Approval request or Question, or the card named. The answer
// goes through the hook call that waits for it. The first answer that reaches the Agent
// wins: once the Agent went on, Primum sends nothing. When no hook call waits any more,
// the Agent asks in its terminal, and only "No, do this instead" still goes there, as keys.

export type ThreadAnswerParams = { thread: number; answer: Answer; card?: number };

const numberPattern = /^[1-9][0-9]{0,15}$/;
const picksPattern = /^[1-9][0-9]?(,[1-9][0-9]?)*$/;

export function parseThreadAnswer(args: readonly string[]): Parsed<ThreadAnswerParams> {
  const read = readOptions(args, ['message', 'card']);
  if (!read.ok) return read;
  const { positionals, values } = read.params;
  const [thread, ...choice] = positionals;
  if (thread === undefined || choice.length === 0) return { ok: false, problem: 'Give the <thread> and the answer.' };
  if (!numberPattern.test(thread)) return { ok: false, problem: `${thread} is not a Thread number. Run \`primum thread list\` to see them.` };
  if (values['card'] !== undefined && !numberPattern.test(values['card'])) return { ok: false, problem: `${values['card']} is not a card number.` };
  const message = values['message']?.replace(/\r\n?/g, '\n');
  let answer: Answer;
  if (choice.length === 1 && choice[0] === 'allow') {
    answer = { kind: 'allow' };
  } else if (choice.length === 1 && choice[0] === 'deny') {
    const problem = message === undefined ? undefined : textProblem(message, '--message');
    if (problem) return { ok: false, problem };
    answer = { kind: 'deny', ...(message === undefined ? {} : { message }) };
  } else if (choice.every((picks) => picksPattern.test(picks))) {
    answer = { kind: 'choose', picks: choice.map((picks) => picks.split(',').map((pick) => Number(pick) - 1)) };
  } else {
    return { ok: false, problem: 'The answer is allow, deny, or the option numbers for each question (for example 2, or 1,3).' };
  }
  if (message !== undefined && answer.kind !== 'deny') return { ok: false, problem: 'Only deny takes a --message.' };
  return { ok: true, params: { thread: Number(thread), answer, ...(values['card'] === undefined ? {} : { card: Number(values['card']) }) } };
}

export async function threadAnswer({ thread: threadId, answer, card }: ThreadAnswerParams, deps: Deps): Promise<Outcome> {
  const { store, modules, statuses, host } = deps;
  const thread = store.threadById(threadId);
  if (!thread) return { result: 'refused', message: `There is no Thread ${threadId}. Run \`primum thread list\` to see them.` };
  const waits = statuses.waits().filter((wait) => wait.threadId === thread.id);
  const wait = card === undefined ? waits.find((one) => one.card.kind !== 'error') : waits.find((one) => one.id === card);
  if (!wait) {
    return {
      result: 'refused',
      message: card === undefined
        ? `The Thread ${thread.id} has no Approval request or Question.`
        : `The card ${card} of the Thread ${thread.id} is gone: it was answered, or the Agent went on.`,
    };
  }
  if (wait.card.kind === 'error') return { result: 'refused', message: `The Thread ${thread.id} stopped on an error. Resume it, or open its Terminal view.` };
  const problem = answerProblem(wait.card, answer);
  if (problem) return { result: 'usage', message: problem };
  const inTerminal: Outcome = { result: 'refused', message: `The Agent of the Thread ${thread.id} asks in its terminal now. Answer in the Terminal view.` };
  if (!wait.held) {
    const module = modules.find((candidate) => candidate.id === thread.agent);
    const keys = wait.card.kind === 'approval' && answer.kind === 'deny' && answer.message ? module?.declineKeys?.(answer.message) : undefined;
    if (!keys) return inTerminal;
    return (await typeKeys(thread.id, keys, host)) ?? { result: 'ok', text: `Answered the Approval request of the Thread ${thread.id} with your text.` };
  }
  const sent = statuses.answer(thread.id, wait.id, answer);
  if (sent === 'gone') return { result: 'refused', message: `The Agent of the Thread ${thread.id} already went on, so Primum sent nothing.` };
  if (sent === 'not-held') return inTerminal;
  const what = wait.card.kind === 'approval' ? 'the Approval request' : 'the Question';
  const done = answer.kind === 'allow' ? 'Allowed' : answer.kind === 'deny' ? 'Denied' : 'Answered';
  return { result: 'ok', text: `${done} ${what} of the Thread ${thread.id}.` };
}

function answerProblem(card: Exclude<Card, { kind: 'error' }>, answer: Answer): string | undefined {
  if (card.kind === 'approval') return answer.kind === 'choose' ? 'This is an Approval request: answer allow or deny.' : undefined;
  if (card.questions.length === 0) return undefined;
  if (answer.kind === 'allow') return 'This is a Question: give the option numbers for each question, or deny.';
  if (answer.kind === 'deny') return undefined;
  if (answer.picks.length !== card.questions.length) return `Give the option numbers for each of the ${card.questions.length} questions.`;
  for (const [index, question] of card.questions.entries()) {
    const picks = answer.picks[index] ?? [];
    if (picks.some((pick) => pick >= question.options.length)) return `Question ${index + 1} has ${question.options.length} options.`;
    if (new Set(picks).size !== picks.length) return `Question ${index + 1} has an option twice.`;
    if (!question.multiSelect && picks.length !== 1) return `Question ${index + 1} takes one option.`;
  }
  return undefined;
}

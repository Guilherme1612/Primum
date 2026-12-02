import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import type { TerminalHost } from './terminal-host.ts';
import { terminalIdOfThread } from './terminal-protocol.ts';
import { findThread, parseThreadRef, type ThreadRef } from './thread.ts';

// `primum thread send [<thread>] <text>`: types the text into the Agent's own input, as
// if the user typed it in the Terminal view. While the Agent works, the Agent itself
// decides what to do with it (it may queue it). At an Approval request the text is the
// answer "No, do this instead": through the hook call that waits for the answer, or else
// with the keys the module knows for it. When a restart of the server lost what the Agent
// asks, it types nothing.

const textLimit = 30_000;
const keyPauseMs = 150;

export type ThreadSendParams = ThreadRef & { text: string };

export function parseThreadSend(args: readonly string[], call: Call): Parsed<ThreadSendParams> {
  if (args.length === 0 || args.length > 2) return { ok: false, problem: 'Give [<thread>] and one <text>; put the text in quotes.' };
  const text = (args.at(-1) ?? '').replace(/\r\n?/g, '\n');
  const problem = textProblem(text, '<text>');
  if (problem) return { ok: false, problem };
  const ref = parseThreadRef(args.slice(0, -1), call);
  return ref.ok ? { ok: true, params: { ...ref.params, text } } : ref;
}

export function textProblem(text: string, name: string): string | undefined {
  if (text.trim() === '') return `The ${name} is empty.`;
  if (text.length > textLimit) return `The ${name} is longer than ${textLimit} letters.`;
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text)) return `The ${name} holds a control character.`;
  return undefined;
}

export async function threadSend({ text, ...ref }: ThreadSendParams, deps: Deps): Promise<Outcome> {
  const { store, modules, statuses } = deps;
  const thread = findThread(store, ref);
  const waits = statuses.waits().filter((wait) => wait.threadId === thread.id);
  if (waits.some((wait) => wait.card.kind === 'unknown')) return asksInTerminal(thread.id);
  const answered: Outcome = { result: 'ok', text: `Answered the Approval request of the Thread ${thread.id} with your text.` };
  const approval = waits.find((wait) => wait.card.kind === 'approval');
  if (approval?.held && statuses.answer(thread.id, approval.id, { kind: 'deny', message: text }) === 'answered') return answered;
  const module = modules.find((candidate) => candidate.id === thread.agent);
  const decline = approval ? module?.declineKeys?.(text) : undefined;
  const typed = await typeKeys(thread.id, decline ?? module?.promptKeys?.(text) ?? [text, '\r'], deps.host);
  if (typed) return typed;
  return decline ? answered : { result: 'ok', text: `Sent the text to the Agent of the Thread ${thread.id}.` };
}

export function asksInTerminal(threadId: number): Outcome {
  return { result: 'refused', message: `The Agent of the Thread ${threadId} asks in its terminal now. Answer in the Terminal view.` };
}

export async function typeKeys(threadId: number, keys: readonly string[], host: TerminalHost): Promise<Outcome | undefined> {
  const terminal = terminalIdOfThread(threadId);
  for (const [index, key] of keys.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, keyPauseMs));
    const status = await host.input(terminal, key);
    if (status === 409 || status === 404) return { result: 'refused', message: `The Agent of the Thread ${threadId} is not running. Run \`primum thread resume ${threadId}\` first.` };
    if (status !== 200) return { result: 'failed', message: `The terminal host did not take the text (HTTP ${status}).` };
  }
  return undefined;
}

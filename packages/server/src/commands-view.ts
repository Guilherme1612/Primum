import { isRecord, isText, parseAll } from './parse-kit.ts';

// What the command palette lists: `GET /commands` gives every entry of the command table,
// in its order. The server builds it in commands.ts; the window parses it below.
//
// `args`: the usage after the words, such as `[<thread>] <title>`; "" when the Command
// takes no arguments.
export type CommandInfo = { words: string[]; args: string; summary: string; kind: 'command' | 'read' };

function parseInfo(value: unknown): CommandInfo | undefined {
  if (!isRecord(value)) return undefined;
  const { words, args, summary, kind } = value;
  if (!Array.isArray(words) || words.length === 0 || !words.every(isText)) return undefined;
  if (!isText(args) || !isText(summary) || (kind !== 'command' && kind !== 'read')) return undefined;
  return { words, args, summary, kind };
}

export function parseCommandList(value: unknown): CommandInfo[] | undefined {
  return parseAll(value, parseInfo);
}

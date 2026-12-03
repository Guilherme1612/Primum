import { HostFailure, type HostContext } from './git-host-module.ts';
import { maskUrlCredentials, scrub } from './log.ts';

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A CLI's error text for a message to the user: on one line, with URL passwords and tokens masked.
export function errorText(stderr: string): string {
  return scrub(stderr.replace(/\s+/g, ' ').trim(), 300) || 'it printed no reason';
}

// How a Git host module runs its CLI and reads the JSON it prints. `missing` and `drift` are
// the messages for a CLI that is not there and for an answer in a shape the module does not know.
export function hostReader(cli: string, messages: { missing: string; drift: string }) {
  const drift = () => new HostFailure(messages.drift);

  async function must(context: HostContext, words: readonly [string, ...string[]], args: readonly string[], input?: string): Promise<string> {
    const result = await context.run(words, args, input);
    if (result.kind === 'ok') return result.stdout;
    if (result.kind === 'missing') throw new HostFailure(messages.missing);
    const line = result.stderr.split(/\r?\n/).map((text) => text.trim().replace(/^ERROR:\s*/, '')).find((text) => text !== '') ?? `it exited with ${result.exit ?? 'no code'}`;
    throw new HostFailure(`${cli} ${words.join(' ')} failed: ${maskUrlCredentials(line).slice(0, 500)}`);
  }

  function parseJson(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw drift();
    }
  }

  function record(value: unknown): Json {
    if (!isRecord(value)) throw drift();
    return value;
  }

  function text(value: unknown): string {
    if (typeof value !== 'string') throw drift();
    return value;
  }

  function list(value: unknown): unknown[] {
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value)) throw drift();
    return value;
  }

  function id(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw drift();
    return value;
  }

  return { must, drift, parseJson, record, text, list, id };
}

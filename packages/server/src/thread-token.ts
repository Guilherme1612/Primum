import { createHash, randomBytes } from 'node:crypto';
import type { Caller } from './outcome.ts';
import type { Store, Thread } from './store.ts';

// A Thread's token: its terminal gets it as PRIMUM_THREAD_TOKEN, `primum` sends it in
// this header, and the store keeps only its hash. It guards against mistakes, not
// against an Agent that tries to get around it (ADR 0006).
export const threadTokenHeader = 'x-primum-thread-token';

export function newThreadToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, hash: hashOf(token) };
}

export function threadOfToken(store: Store, token: string): Thread | undefined {
  return /^[0-9a-f]{64}$/.test(token) ? store.threadByTokenHash(hashOf(token)) : undefined;
}

// A call with no token has the user's full rights; a call with a token that no Thread
// has gets no rights at all.
export function callerOf(store: Store, token: string | undefined): Caller | undefined {
  if (token === undefined) return { kind: 'user' };
  const thread = threadOfToken(store, token);
  return thread && { kind: 'thread', threadId: thread.id };
}

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

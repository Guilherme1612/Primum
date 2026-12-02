// One thing the Chat view draws. `id` is the Agent's own id for it, so a later hook can
// complete it: the text of one message, or one tool call and its result.
export type ChatBlock =
  | { kind: 'user'; text: string }
  // The Agent's text arrives in pieces, possibly out of order; `parts[i]` is piece i.
  | { kind: 'text'; id: string; parts: string[] }
  // A command the Agent ran. `output` is null until the result comes.
  | { kind: 'command'; id: string; command: string; output: string | null; failed: boolean }
  | { kind: 'edit'; id: string; path: string; added: number; removed: number; done: boolean; failed: boolean }
  | { kind: 'tool'; id: string; name: string; detail: string; done: boolean; failed: boolean }
  | { kind: 'turn-end' };

// One turn: the user's prompt and everything the Agent did for it, in order. `id` is
// the Agent's own id of the prompt.
export type ChatTurn = { id: string; blocks: ChatBlock[] };

// A turn as the store keeps it: `position` orders the turns of a Thread, and `version`
// grows with every change, so a window asks only for what changed since it last read.
export type StoredTurn = ChatTurn & { position: number; version: number };

// What `GET /threads/<id>/chat?since=<version>` answers.
export type ChatPage = { version: number; turns: StoredTurn[] };

export type SlashCommand = { name: string; description: string; argumentHint: string };

// What `GET /threads/<id>/commands` answers: the Agent's `/` commands, and those whose
// menu only the terminal draws (`always`, or `bare` when only the command alone does).
export type SlashList = { commands: SlashCommand[]; menu: Readonly<Record<string, 'always' | 'bare'>> };

export function parseSlashList(value: unknown): SlashList | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { commands, menu } = value as Record<string, unknown>;
  if (!Array.isArray(commands) || typeof menu !== 'object' || menu === null) return undefined;
  const parsed: SlashCommand[] = [];
  for (const command of commands) {
    const { name, description, argumentHint } = (typeof command === 'object' && command !== null ? command : {}) as Record<string, unknown>;
    if (typeof name !== 'string' || typeof description !== 'string' || typeof argumentHint !== 'string') return undefined;
    parsed.push({ name, description, argumentHint });
  }
  const entries = Object.entries(menu);
  if (!entries.every(([, kind]) => kind === 'always' || kind === 'bare')) return undefined;
  return { commands: parsed, menu: Object.fromEntries(entries) as Record<string, 'always' | 'bare'> };
}

export const outputLimit = 8_000;

export function clip(text: string): string {
  return text.length <= outputLimit ? text : `${text.slice(0, outputLimit)}\n…`;
}

// A block from outside (a store row, a module's input, the server's answer). A kind this
// version does not know comes back as `unknown`, named, so the caller can report drift.
export function parseChatBlock(value: unknown): ChatBlock | { unknown: string } {
  if (typeof value !== 'object' || value === null) return { unknown: 'not-an-object' };
  const block = value as Record<string, unknown>;
  const text = (key: string) => typeof block[key] === 'string';
  const flag = (key: string) => typeof block[key] === 'boolean';
  const count = (key: string) => Number.isInteger(block[key]) && (block[key] as number) >= 0;
  const ok = (valid: boolean, kind: string) => (valid ? (value as ChatBlock) : { unknown: kind });
  switch (block['kind']) {
    case 'user':
      return ok(text('text'), 'user');
    case 'text':
      return ok(text('id') && Array.isArray(block['parts']) && (block['parts'] as unknown[]).every((part) => typeof part === 'string'), 'text');
    case 'command':
      return ok(text('id') && text('command') && (block['output'] === null || text('output')) && flag('failed'), 'command');
    case 'edit':
      return ok(text('id') && text('path') && count('added') && count('removed') && flag('done') && flag('failed'), 'edit');
    case 'tool':
      return ok(text('id') && text('name') && text('detail') && flag('done') && flag('failed'), 'tool');
    case 'turn-end':
      return { kind: 'turn-end' };
    default:
      return { unknown: kindName(block['kind']) };
  }
}

export function isChatBlock(value: ChatBlock | { unknown: string }): value is ChatBlock {
  return !('unknown' in value);
}

export function parseChatPage(value: unknown): ChatPage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { version, turns } = value as Record<string, unknown>;
  if (!Number.isInteger(version) || !Array.isArray(turns)) return undefined;
  const parsed: StoredTurn[] = [];
  for (const turn of turns) {
    if (typeof turn !== 'object' || turn === null) return undefined;
    const { id, position, version: turnVersion, blocks } = turn as Record<string, unknown>;
    if (typeof id !== 'string' || typeof position !== 'number' || !Number.isInteger(turnVersion) || !Array.isArray(blocks)) return undefined;
    const known = blocks.map(parseChatBlock);
    if (!known.every(isChatBlock)) return undefined;
    parsed.push({ id, position, version: turnVersion as number, blocks: known });
  }
  return { version: version as number, turns: parsed };
}

// A name from outside data, safe for the log and the window: a short word or `unknown`.
export function kindName(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : 'unknown';
}

// The turns from the Agent's own record are the truth once they are written: each one
// that the store lacks or holds otherwise is saved. A turn the store lacks goes between
// the stored turns around it, so the Thread keeps the record's order.
export function backfillChanges(stored: readonly StoredTurn[], record: readonly ChatTurn[]): { turn: ChatTurn; position: number }[] {
  const byId = new Map(stored.map((turn) => [turn.id, turn]));
  const changes: { turn: ChatTurn; position: number }[] = [];
  let before: number | undefined;
  for (const [index, turn] of record.entries()) {
    const known = byId.get(turn.id);
    if (known) {
      before = known.position;
      if (JSON.stringify(known.blocks) !== JSON.stringify(turn.blocks)) changes.push({ turn, position: known.position });
      continue;
    }
    const after = record.slice(index + 1).map((next) => byId.get(next.id)?.position).find((position) => position !== undefined);
    const last = stored.length === 0 ? 0 : Math.max(...stored.map((stored) => stored.position));
    const low = before ?? (after ?? last + 1) - 1;
    const position = after === undefined ? Math.max(low, last) + 1 : (low + after) / 2;
    changes.push({ turn, position });
    before = position;
  }
  return changes;
}

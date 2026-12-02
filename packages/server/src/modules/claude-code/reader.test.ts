import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ChatBlock } from '../../chat.ts';
import { claudeReader, hookStep, turnsOfRecord } from './reader.ts';

const fixtures = join(import.meta.dirname, 'fixtures');
const sessionId = '00000000-0000-4000-8000-000000000001';
const promptId = '0000000a-0000-4000-8000-000000000001';
const worktree = 'C:\\work\\app';

type Hook = { event: string; input: Record<string, unknown> };

function hooks(): Hook[] {
  return readFileSync(join(fixtures, 'hooks.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Hook);
}

function play(calls: readonly Hook[]): { turns: Map<string, ChatBlock[]>; drift: string[] } {
  const turns = new Map<string, ChatBlock[]>();
  const drift: string[] = [];
  for (const { event, input } of calls) {
    const step = hookStep(event, input);
    if (!step) continue;
    if ('drift' in step) drift.push(step.drift);
    else turns.set(step.turn, step.change(turns.get(step.turn) ?? []));
  }
  return { turns, drift };
}

const pieces = (from: number, count: number, message: number) =>
  Array.from({ length: count }, (_, index) => `placeholder piece ${message}.${from + index} `);

describe('the Claude Code reader', () => {
  test('makes the Chat view blocks of a recorded hook sequence', () => {
    const { turns, drift } = play(hooks());
    expect(drift).toEqual([]);
    expect([...turns.keys()]).toEqual([promptId]);
    expect(turns.get(promptId)).toEqual([
      { kind: 'user', text: 'placeholder prompt words' },
      { kind: 'text', id: '0000000c-0000-4000-8000-000000000001', parts: pieces(0, 2, 1) },
      { kind: 'edit', id: 'toolu_placeholder_1', path: 'hello.txt', added: 1, removed: 0, done: true, failed: false },
      {
        kind: 'command',
        id: 'toolu_placeholder_2',
        command: 'placeholder command',
        output: 'placeholder output line one\nplaceholder output line two',
        failed: false,
      },
      { kind: 'text', id: '0000000c-0000-4000-8000-000000000002', parts: pieces(0, 6, 2) },
      { kind: 'turn-end' },
    ]);
  });

  test('a command shows as running until its result comes', () => {
    const calls = hooks();
    const upToBash = calls.slice(0, calls.findIndex((call) => call.event === 'PreToolUse' && call.input['tool_name'] === 'Bash') + 1);
    const blocks = play(upToBash).turns.get(promptId) ?? [];
    expect(blocks.at(-1)).toEqual({ kind: 'command', id: 'toolu_placeholder_2', command: 'placeholder command', output: null, failed: false });
  });

  test('joins MessageDisplay pieces that arrive out of order, at the place of the first one', () => {
    const calls = hooks();
    const texts = calls.filter((call) => call.event === 'MessageDisplay' && call.input['message_id'] === '0000000c-0000-4000-8000-000000000002');
    const others = calls.filter((call) => !texts.includes(call));
    const stop = others.pop();
    const { turns } = play([...others, ...texts.reverse(), ...(stop ? [stop] : [])]);
    const blocks = turns.get(promptId) ?? [];
    expect(blocks.map((block) => block.kind)).toEqual(['user', 'text', 'edit', 'command', 'text', 'turn-end']);
    expect(blocks[4]).toEqual({ kind: 'text', id: '0000000c-0000-4000-8000-000000000002', parts: pieces(0, 6, 2) });

    const write = calls.findIndex((call) => call.event === 'PreToolUse' && call.input['tool_name'] === 'Write');
    const late = calls.findIndex((call) => call.event === 'MessageDisplay' && call.input['index'] === 1);
    expect(late).toBeGreaterThan(write);
  });

  test('a subagent hook draws nothing, and a hook with no prompt id is drift', () => {
    const [, prompt] = hooks();
    if (!prompt) throw new Error('The fixture has no UserPromptSubmit.');
    expect(hookStep('PreToolUse', { ...prompt.input, agent_id: 'placeholder-agent', tool_name: 'Bash' })).toBeUndefined();
    expect(hookStep('Stop', { session_id: sessionId })).toEqual({ drift: 'Stop.prompt_id' });
    expect(hookStep('SessionStart', {})).toBeUndefined();
  });

  describe('backfill from the session file', () => {
    let config: string | undefined;
    const before = process.env['CLAUDE_CONFIG_DIR'];
    afterEach(() => {
      if (before === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = before;
      if (config) rmSync(config, { recursive: true, force: true });
    });

    test('reads the whole turn from <config>/projects/*/<session>.jsonl', () => {
      config = mkdtempSync(join(tmpdir(), 'primum-reader-'));
      mkdirSync(join(config, 'projects', 'C--work-app'), { recursive: true });
      copyFileSync(join(fixtures, 'session.jsonl'), join(config, 'projects', 'C--work-app', `${sessionId}.jsonl`));
      process.env['CLAUDE_CONFIG_DIR'] = config;

      const record = claudeReader.record?.({ sessionId, worktree });
      if (!Array.isArray(record)) throw new Error(`The record is not a list of turns: ${JSON.stringify(record)}`);
      expect(record.map((turn) => turn.id)).toEqual([promptId]);
      const blocks = record[0]?.blocks ?? [];
      expect(blocks.map((block) => block.kind)).toEqual(['user', 'text', 'edit', 'command', 'text', 'turn-end']);
      expect(blocks[0]).toEqual({ kind: 'user', text: 'placeholder prompt words' });
      expect(blocks[1]).toMatchObject({ kind: 'text', parts: ['placeholder reply 1'] });
      expect(blocks[2]).toMatchObject({ kind: 'edit', id: 'toolu_placeholder_1', added: 1, removed: 0, done: true, failed: false });
      expect(blocks[2]).toHaveProperty('path', process.platform === 'win32' ? 'hello.txt' : 'C:\\work\\app\\hello.txt');
      expect(blocks[3]).toEqual({
        kind: 'command',
        id: 'toolu_placeholder_2',
        command: 'placeholder command',
        output: 'placeholder output line one\nplaceholder output line two',
        failed: false,
      });
      expect(blocks[4]).toMatchObject({ kind: 'text', parts: ['placeholder reply 2'] });
    });

    test('a session with no file has no turns yet', () => {
      config = mkdtempSync(join(tmpdir(), 'primum-reader-'));
      process.env['CLAUDE_CONFIG_DIR'] = config;
      expect(claudeReader.record?.({ sessionId, worktree })).toEqual([]);
    });
  });

  test('a content block of a kind the reader does not know is drift, by its kind name only', () => {
    const text = readFileSync(join(fixtures, 'session.jsonl'), 'utf8');
    const entry = JSON.stringify({
      type: 'assistant',
      uuid: '0000000e-0000-4000-8000-0000000000ff',
      message: { content: [{ type: 'hologram', words: 'placeholder words' }] },
    });
    expect(turnsOfRecord(`${text}\n${entry}\n`, worktree)).toEqual({ drift: 'assistant:hologram' });
  });

  test('a half-written last line is skipped', () => {
    const text = readFileSync(join(fixtures, 'session.jsonl'), 'utf8');
    const record = turnsOfRecord(`${text}{"type":"assistant","mess`, worktree);
    expect(Array.isArray(record) && record.length).toBe(1);
  });

  test('the fixtures hold placeholder words only', () => {
    for (const file of ['hooks.jsonl', 'session.jsonl']) {
      const text = readFileSync(join(fixtures, file), 'utf8');
      expect(text).not.toMatch(/Users|\/home\/|sk-ant|@[a-z0-9-]+\.[a-z]/i);
      expect(text).not.toMatch(/hello\.txt with the word/i);
    }
  });
});

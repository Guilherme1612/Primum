import { describe, expect, test } from 'vitest';
import { claudeHookReport } from './hooks.ts';

const bash = { tool_name: 'Bash', tool_input: { command: 'placeholder command', description: 'placeholder' } };
const question = {
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      { question: 'Pick a colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'a' }, { label: 'Blue', description: 'b' }] },
      { question: 'Pick sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S', description: '' }, { label: 'M', description: '' }, { label: 'L', description: '' }] },
    ],
  },
};

describe('the Claude Code hook report', () => {
  test('pairs a PermissionRequest with its PreToolUse by tool and input, and answers it with a decision', () => {
    const pre = claudeHookReport('PreToolUse', { ...bash, tool_use_id: 'call-1' });
    const ask = claudeHookReport('PermissionRequest', { ...bash, permission_suggestions: [] })?.ask;
    expect(pre?.tool?.key).toBe(ask?.key);
    expect(ask?.card).toEqual({ kind: 'approval', tool: 'Bash', detail: 'placeholder command' });
    const decision = (answer: Parameters<NonNullable<NonNullable<typeof ask>['reply']>>[0]) => JSON.parse(ask?.reply?.(answer) ?? '');
    expect(decision({ kind: 'allow' })).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(decision({ kind: 'deny', message: 'do this instead' }).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'do this instead' });
  });

  test('answers an AskUserQuestion with its labels, joined for a question that takes more than one', () => {
    const ask = claudeHookReport('PermissionRequest', question)?.ask;
    expect(ask?.card.kind).toBe('question');
    const output = JSON.parse(ask?.reply?.({ kind: 'choose', picks: [[1], [0, 2]] }) ?? '');
    expect(output.hookSpecificOutput.decision).toEqual({
      behavior: 'allow',
      updatedInput: { ...question.tool_input, answers: { 'Pick a colour?': 'Blue', 'Pick sizes?': 'S, L' } },
    });
  });

  test('a question it cannot read waits for the terminal, with no hold', () => {
    const ask = claudeHookReport('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'x' }] } })?.ask;
    expect(ask).toEqual({ card: { kind: 'question', questions: [] }, key: expect.any(String) });
  });

  test("names the subagent that asks, and a StopFailure's reason in plain words", () => {
    const sub = claudeHookReport('PermissionRequest', { ...bash, agent_id: 'a1', agent_type: 'helper' });
    expect(sub?.from).toEqual({ id: 'a1', type: 'helper' });
    expect(claudeHookReport('SubagentStop', { agent_id: 'a1', agent_type: 'helper' })).toEqual({ from: { id: 'a1', type: 'helper' }, movedOn: true });
    expect(claudeHookReport('StopFailure', { error: 'rate_limit', last_assistant_message: 'placeholder' })).toEqual({
      movedOn: true,
      error: { reason: 'The Agent hit a rate limit.', text: 'placeholder' },
    });
    expect(claudeHookReport('StopFailure', { error: 'toString' })?.error?.reason).toBe('The Agent stopped on an error.');
  });

  test('a Stop with background work keeps the turn going', () => {
    expect(claudeHookReport('Stop', { background_tasks: [{ status: 'running' }] })?.turn).toBe('working');
    expect(claudeHookReport('Stop', { background_tasks: [{ status: 'completed' }] })?.turn).toBe('finished');
  });
});

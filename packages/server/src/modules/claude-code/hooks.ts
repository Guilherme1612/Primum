import type { Answer, AskCard, HookReport, Question } from '../../agent-module.ts';
import { clip } from '../../chat.ts';
import { detailOf } from './reader.ts';

// `PermissionRequest` comes for an Approval request and for `AskUserQuestion`, with no
// `tool_use_id`, so it pairs with its `PreToolUse` by tool name and input.

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};

const commandTools = new Set(['Bash', 'PowerShell']);
const editTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export function claudeHookReport(event: string, input: unknown): HookReport | undefined {
  const fields = fieldsOf(input);
  const from = subagentOf(fields);
  const own = from ? { from } : {};
  switch (event) {
    case 'UserPromptSubmit':
      return { turn: 'working', movedOn: true };
    case 'PreToolUse': {
      const tool = toolOf(fields, false);
      const ask = fields['tool_name'] === 'AskUserQuestion' && tool ? { card: questionCard(fields), key: tool.key } : undefined;
      return { ...own, turn: 'working', ...(tool ? { tool } : {}), ...(ask ? { ask } : {}) };
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const tool = toolOf(fields, true);
      return { ...own, turn: 'working', ...(tool ? { tool } : {}) };
    }
    case 'PermissionRequest':
      return { ...own, ask: permissionAsk(fields) };
    // A permission prompt comes about 6 s after its PermissionRequest, often
    // once the user has answered, so only an MCP question counts here.
    case 'Notification':
      return fields['notification_type'] === 'elicitation_dialog' ? { ...own, ask: { card: { kind: 'question', questions: [] } } } : undefined;
    // Stop also fires while a background subagent works.
    case 'Stop':
      return { turn: hasBackgroundWork(fields['background_tasks']) ? 'working' : 'finished', movedOn: true };
    case 'SubagentStop':
      return from ? { from, movedOn: true } : undefined;
    case 'StopFailure':
      return { movedOn: true, error: { reason: reasonOf(fields['error']), text: errorText(fields) } };
    default:
      return undefined;
  }
}

function subagentOf(fields: Fields): HookReport['from'] {
  const { agent_id: id, agent_type: type } = fields;
  return typeof id === 'string' && id !== '' ? { id, type: typeof type === 'string' ? type : '' } : undefined;
}

function callKey(fields: Fields): string | undefined {
  const name = fields['tool_name'];
  return typeof name === 'string' ? `${name}\n${JSON.stringify(fields['tool_input'] ?? null)}` : undefined;
}

function toolOf(fields: Fields, ended: boolean): HookReport['tool'] {
  const id = fields['tool_use_id'];
  const key = callKey(fields);
  return typeof id === 'string' && key !== undefined ? { id, key, ended } : undefined;
}

function permissionAsk(fields: Fields): NonNullable<HookReport['ask']> {
  const key = callKey(fields);
  const card: AskCard = fields['tool_name'] === 'AskUserQuestion' ? questionCard(fields) : approvalCard(fields);
  if (card.kind === 'question' && card.questions.length === 0) return { card, ...(key ? { key } : {}) };
  const reply = (answer: Answer) => decision(card, fieldsOf(fields['tool_input']), answer);
  return { card, reply, ...(key ? { key } : {}) };
}

function approvalCard(fields: Fields): AskCard {
  const tool = typeof fields['tool_name'] === 'string' ? fields['tool_name'] : '';
  const input = fieldsOf(fields['tool_input']);
  const main = commandTools.has(tool) ? input['command'] : editTools.has(tool) ? (input['file_path'] ?? input['notebook_path']) : undefined;
  return { kind: 'approval', tool, detail: clip(typeof main === 'string' ? main : detailOf(input)) };
}

function questionCard(fields: Fields): AskCard {
  const raw = fieldsOf(fields['tool_input'])['questions'];
  const questions: Question[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const { question, header, multiSelect, options } = fieldsOf(item);
    if (typeof question !== 'string' || !Array.isArray(options)) return { kind: 'question', questions: [] };
    const parsed = options.map((option) => {
      const { label, description } = fieldsOf(option);
      return typeof label === 'string' ? { label, description: typeof description === 'string' ? description : '' } : undefined;
    });
    if (parsed.length === 0 || parsed.some((option) => option === undefined)) return { kind: 'question', questions: [] };
    questions.push({
      question,
      header: typeof header === 'string' ? header : '',
      multiSelect: multiSelect === true,
      options: parsed as Question['options'],
    });
  }
  return { kind: 'question', questions };
}

// An answer to a question is an allow whose `updatedInput` adds `answers`: each
// question's text to its picked labels, joined with ", " when it takes more than one.
function decision(card: AskCard, toolInput: Fields, answer: Answer): string {
  let chosen: Fields;
  if (answer.kind === 'deny') {
    chosen = { behavior: 'deny', ...(answer.message ? { message: answer.message } : {}) };
  } else if (card.kind === 'approval' && answer.kind === 'allow') {
    chosen = { behavior: 'allow' };
  } else if (card.kind === 'question' && answer.kind === 'choose') {
    const answers = Object.fromEntries(
      card.questions.map((question, index) => [
        question.question,
        (answer.picks[index] ?? []).map((pick) => question.options[pick]?.label ?? '').join(', '),
      ]),
    );
    chosen = { behavior: 'allow', updatedInput: { ...toolInput, answers } };
  } else {
    return '';
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: chosen } });
}

const endedTask = new Set(['completed', 'failed', 'killed', 'cancelled', 'stopped']);

function hasBackgroundWork(tasks: unknown): boolean {
  if (!Array.isArray(tasks)) return false;
  return tasks.some((task: unknown) => {
    const status = fieldsOf(task)['status'];
    return typeof status !== 'string' || !endedTask.has(status);
  });
}

const reasons = new Map([
  ['rate_limit', 'The Agent hit a rate limit.'],
  ['authentication_failed', 'The Agent could not sign in.'],
  ['billing_error', 'The Agent account has a billing problem.'],
  ['server_error', 'The model service had an error.'],
  ['max_output_tokens', 'The answer of the Agent was too long.'],
  ['invalid_request', 'The model service refused the request.'],
]);

function reasonOf(error: unknown): string {
  return (typeof error === 'string' ? reasons.get(error) : undefined) ?? 'The Agent stopped on an error.';
}

function errorText(fields: Fields): string {
  const text = [fields['last_assistant_message'], fields['error_details']].find((part) => typeof part === 'string' && part.trim() !== '');
  return typeof text === 'string' ? clip(text) : '';
}

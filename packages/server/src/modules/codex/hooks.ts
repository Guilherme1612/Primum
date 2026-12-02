import type { Answer, HookReport } from '../../agent-module.ts';
import { clip } from '../../chat.ts';
import { callKey, fieldsOf, permissionDecision, toolOf } from '../hook-kit.ts';

// No hook can answer a Codex question, so its card has no reply and points to the
// Terminal view. `Interrupt` moves on past every wait: the core then releases a held
// `PermissionRequest` with no decision.

const questionTool = 'request_user_input';

export function codexHookReport(event: string, input: unknown): HookReport | undefined {
  const fields = fieldsOf(input);
  switch (event) {
    case 'SessionStart':
      return {};
    case 'UserPromptSubmit':
      return { turn: 'working', movedOn: true };
    case 'PreToolUse': {
      const tool = toolOf(fields, false);
      const ask = tool && fields['tool_name'] === questionTool ? { card: { kind: 'question' as const, questions: [] }, key: tool.key } : undefined;
      return { turn: 'working', ...(tool ? { tool } : {}), ...(ask ? { ask } : {}) };
    }
    case 'PostToolUse': {
      const tool = toolOf(fields, true);
      return { turn: 'working', ...(tool ? { tool } : {}) };
    }
    case 'PermissionRequest': {
      const key = callKey(fields);
      const tool = typeof fields['tool_name'] === 'string' ? fields['tool_name'] : '';
      return { ask: { card: { kind: 'approval', tool, detail: commandDetail(fields['tool_input']) }, reply: decision, ...(key ? { key } : {}) } };
    }
    case 'Stop':
    case 'Interrupt':
      return { turn: 'finished', movedOn: true };
    default:
      return undefined;
  }
}

function commandDetail(toolInput: unknown): string {
  const command = fieldsOf(toolInput)['command'];
  if (typeof command === 'string') return clip(command);
  if (Array.isArray(command) && command.every((part) => typeof part === 'string')) return clip(command.join(' '));
  return toolInput === undefined ? '' : clip(JSON.stringify(toolInput));
}

function decision(answer: Answer): string {
  if (answer.kind === 'choose') return '';
  return permissionDecision(answer.kind === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: answer.message });
}

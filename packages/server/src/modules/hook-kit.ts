import type { HookReport, Question } from '../agent-module.ts';

// What the Agent modules share. It names no Agent, so a module that imports it still
// imports no other module.

export type Fields = Record<string, unknown>;

export const fieldsOf = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};

export const primumNote =
  'You are in a Primum Thread. `primum help` lists the Primum Commands you can run. Your reach is this Thread.';

// A tool call named by its tool and input, for an Agent whose hook input has `tool_name`,
// `tool_input` and `tool_use_id`.
export function callKey(fields: Fields): string | undefined {
  const name = fields['tool_name'];
  return typeof name === 'string' ? `${name}\n${JSON.stringify(fields['tool_input'] ?? null)}` : undefined;
}

export function toolOf(fields: Fields, ended: boolean): HookReport['tool'] {
  const id = fields['tool_use_id'];
  const key = callKey(fields);
  return typeof id === 'string' && key !== undefined ? { id, key, ended } : undefined;
}

// What a `PermissionRequest` hook prints: allow the call, with `updatedInput` when the
// answer changes its input, or deny it, with the user's message when there is one.
export function permissionDecision(decision: { behavior: 'allow'; updatedInput?: Fields } | { behavior: 'deny'; message?: string | undefined }): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
}

// The questions of a question card, each with `question`, `header`, its options (each
// with `label` and `description`) and the flag named `multiKey`. When one question or
// option lacks its text, none comes: only the Terminal view shows what the Agent asks.
export function questionsOf(raw: unknown, multiKey: string): Question[] {
  const questions: Question[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const fields = fieldsOf(item);
    const { question, header, options } = fields;
    if (typeof question !== 'string' || !Array.isArray(options)) return [];
    const parsed = options.map((option) => {
      const { label, description } = fieldsOf(option);
      return typeof label === 'string' ? { label, description: typeof description === 'string' ? description : '' } : undefined;
    });
    if (parsed.length === 0 || parsed.some((option) => option === undefined)) return [];
    questions.push({
      question,
      header: typeof header === 'string' ? header : '',
      multiSelect: fields[multiKey] === true,
      options: parsed as Question['options'],
    });
  }
  return questions;
}

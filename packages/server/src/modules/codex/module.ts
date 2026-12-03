import { everyOs, type AgentModule, type AgentSignal } from '../../agent-module.ts';
import { primumNote } from '../hook-kit.ts';
import { codexHookReport } from './hooks.ts';

// The Codex facts this module leans on, none of them checked against a live Codex yet:
// - `-c hooks.<Event>=[...]` adds hooks for one session, from the command line.
// - A hook group in TOML is `[{hooks=[{type='command',command='<text>'}]}]`.
// - Codex runs a hook command through a shell: cmd.exe /C on Windows, the user's shell elsewhere.
// - `resume --last` in a folder opens that folder's newest session.
// - A `-c` option goes before the `resume` subcommand.
// - The hook input names the tool call as Claude Code does: `tool_name`, `tool_input`,
//   `tool_use_id`.
// - A `PermissionRequest` hook decides with
//   `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"|"deny"}}}`.
// - `request_user_input` is the tool that asks the user a question.
// - The `activity` item of `terminal_title` puts a braille spinner glyph first while Codex
//   works, and an "action required" text while it waits for the user.
const hookEvents = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt'] as const;

// The bare name, not the full path of `primum`: a home path can hold a space, and no quote
// passes through cmd.exe. The Thread terminal puts `~/.primum/bin` first on the PATH, so the
// name finds the fixed program, and the text is the same on every machine, so one `/hooks`
// trust holds for every Thread.
const hookCommand = (event: string) => `primum hook codex ${event}`;

// Each argument stays free of `"`, `%` and line breaks, which cmd.exe cannot pass to
// `codex.cmd`, so every TOML string is a literal string in single quotes.
const hookArg = (event: string) => `hooks.${event}=[{hooks=[{type='command',command='${hookCommand(event)}'}]}]`;

const titleSignal = (title: string): AgentSignal | undefined => {
  if (/^[⠀-⣿]/u.test(title.trimStart())) return 'working';
  if (/action required/i.test(title)) return 'approval-request';
  return undefined;
};

export const codex: AgentModule = {
  id: 'codex',
  displayName: 'Codex',
  command: 'codex',
  install: everyOs('npm install -g @openai/codex'),
  machineChange: 'Codex: Primum passes its hooks with each launch and writes no Codex file; you trust them once with /hooks.',
  startArgs: () => primumArgs(),
  resumeArgs: () => [...primumArgs(), 'resume', '--last'],
  hookReport: codexHookReport,
  hookHint: "Codex skips Primum's hooks until you trust them: type /hooks.",
  titleSignal,
};

function primumArgs(): string[] {
  return [...hookEvents.flatMap((event) => ['-c', hookArg(event)]), '-c', `developer_instructions='${primumNote}'`];
}

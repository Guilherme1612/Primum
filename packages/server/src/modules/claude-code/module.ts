import { join } from 'node:path';
import type { AgentLaunch, AgentModule, AgentSignal } from '../../agent-module.ts';
import { primumNote } from '../hook-kit.ts';
import { claudeHookReport } from './hooks.ts';
import { claudeReader, sessionFile } from './reader.ts';
import { initializeCommands } from './slash-commands.ts';

// `MessageDisplay` streams the Agent's text to the Chat view.
const hookEvents = [
  'UserPromptSubmit', 'MessageDisplay', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification',
  'Stop', 'StopFailure', 'SubagentStop',
] as const;

// Keys at Claude Code's input. A prompt goes in as a bracketed paste, so a line break in it
// stays in the prompt, and Enter sends it. At a permission prompt, Down Down picks
// "3. No, and tell Claude what to do differently", Tab opens its text.
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const down = '\x1b[B';

const menuCommands = Object.fromEntries([
  ...['advisor', 'config', 'copy', 'permissions', 'release-notes', 'skills', 'status', 'teleport', 'theme', 'help', 'hooks', 'memory',
    'tasks', 'rewind', 'ide', 'scroll-speed', 'setup-bedrock', 'setup-vertex', 'rate-limit-options', 'bug', 'feedback', 'workflows',
    'artifacts', 'powerup', 'remote-env', 'usage'].map((name) => [name, 'always'] as const),
  ...['export', 'mcp', 'model', 'plugin', 'resume', 'btw'].map((name) => [name, 'bare'] as const),
]);

// Claude Code 2.1.333: `--session-id <uuid>` starts a session with Primum's id, and
// `--resume <id>` opens it again. A session that never got any input has no session
// file, and `--resume` then fails with "No conversation found", so that one starts
// again with the same id.
//
// `--settings` takes the hooks from a file rather than inline JSON, because a quote in
// an argument cannot pass through cmd.exe, which starts the Agent after a Setup command.
// Each hook entry is the exec form (`command` plus `args`), which Claude Code starts
// with no shell, so the path of `primum` needs no quoting on any system.
export const claudeCode: AgentModule = {
  id: 'claude',
  displayName: 'Claude Code',
  command: 'claude',
  install: {
    win32: 'irm https://claude.ai/install.ps1 | iex',
    darwin: 'curl -fsSL https://claude.ai/install.sh | bash',
    linux: 'curl -fsSL https://claude.ai/install.sh | bash',
  },
  machineChange: 'Claude Code: Primum passes its hooks and its note with each launch and writes no Claude Code file.',
  nestedEnv: { marker: 'CLAUDECODE', remove: ['CLAUDECODE', 'CLAUDE_CODE_*', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT'] },
  launchFiles: ({ primum }) => ({ 'settings.json': hookSettings(primum) }),
  startArgs: (launch) => [...primumArgs(launch), '--session-id', launch.sessionId],
  resumeArgs: (launch) =>
    [...primumArgs(launch), ...(hasSessionFile(launch) ? ['--resume', launch.sessionId] : ['--session-id', launch.sessionId])],
  hookReport: claudeHookReport,
  titleSignal,
  reader: claudeReader,
  promptKeys: (text) => [paste(text), '\r'],
  declineKeys: (text) => [down, down, '\t', paste(text), '\r'],
  slashCommands: initializeCommands,
  menuCommands,
};

function primumArgs({ launchFolder }: AgentLaunch): string[] {
  return ['--settings', join(launchFolder, 'settings.json'), '--append-system-prompt', primumNote];
}

function hookSettings(primum: string): string {
  const entry = (event: string) => [
    { hooks: [{ type: 'command', command: primum, args: ['hook', 'claude', event], ...(event === 'PermissionRequest' ? { timeout: 600 } : {}) }] },
  ];
  return JSON.stringify({ hooks: Object.fromEntries(hookEvents.map((event) => [event, entry(event)])) }, null, 2);
}

// Claude Code puts `✳` before its title while it waits, and a spinner glyph (a braille
// dot pattern or a half-filled circle) while it works.
function titleSignal(title: string): AgentSignal | undefined {
  const first = String.fromCodePoint(title.trimStart().codePointAt(0) ?? 32);
  if (first === '✳') return 'idle';
  if (/^[⠀-⣿◐◓◑◒]$/u.test(first)) return 'working';
  return undefined;
}

function hasSessionFile({ sessionId }: AgentLaunch): boolean {
  return sessionFile(sessionId) !== undefined;
}

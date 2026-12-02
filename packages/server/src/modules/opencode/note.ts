import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentNotice } from '../../agent-module.ts';
import { replaceFile } from '../../home.ts';
import { addInstruction } from './config-note.ts';
import { configFiles, configFolder, restartCommand } from './facts.ts';

// The note OpenCode reads in every session, and the empty file that records that Primum
// added its line once.
export const noteFile = (home: string) => join(home, 'opencode-note.md');
const recordFile = (home: string) => join(home, 'agents', 'opencode', 'config-line-added');

// OpenCode takes no prompt per session from Primum, so its global config gets one
// `instructions` line that points at Primum's note. Primum adds the line once: a user who
// takes it out keeps it out. A file Primum cannot read or write stays as it is.
export function addNoteLine(home: string, primum: string, env: NodeJS.ProcessEnv): AgentNotice | undefined {
  const note = noteFile(home);
  const record = recordFile(home);
  const folder = configFolder(env);
  const file = configFiles.map((name) => join(folder, name)).find((path) => existsSync(path)) ?? join(folder, configFiles[0]);
  try {
    writeFileSync(note, noteText(primum));
    if (existsSync(record)) return undefined;
    const edit = addInstruction(existsSync(file) ? readFileSync(file, 'utf8') : '', note);
    if (edit.kind === 'unreadable') return hint(file, note, edit.problem);
    mkdirSync(dirname(record), { recursive: true });
    if (edit.kind === 'added') {
      mkdirSync(folder, { recursive: true });
      // A dotfile manager links the config; a write over the link would cut it.
      replaceFile(existsSync(file) ? realpathSync(file) : file, edit.text);
    }
    writeFileSync(record, '');
    if (edit.kind === 'present') return undefined;
  } catch (error) {
    return hint(file, note, error instanceof Error ? error.message : String(error));
  }
  return {
    kind: 'changed',
    text:
      `Primum added one line to your OpenCode config, ${file}: an instructions entry for ${note}, which tells OpenCode how to ` +
      `use primum in a Thread. Primum does this once; take the line out to turn it off. If OpenCode runs already, run ` +
      `\`${restartCommand}\` so it reads the line.`,
  };
}

function hint(file: string, note: string, problem: string): AgentNotice {
  return {
    kind: 'hint',
    text: `Primum could not add its note to your OpenCode config, ${file}, and changed nothing: ${problem}. Add "${note}" to its "instructions" list yourself.`,
  };
}

function noteText(primum: string): string {
  return [
    '# Primum',
    '',
    'When the current folder is inside a Primum Thread worktree, this session is the Agent of that Primum Thread.',
    `Run \`"${primum}" help\` there to list the Primum Commands you can run. Your reach is that Thread.`,
    'Outside a Thread worktree, run primum only when the user asks.',
    '',
  ].join('\n');
}

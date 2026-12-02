import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ChatReader, ReaderStep } from '../../agent-module.ts';
import { clip, kindName, type ChatBlock, type ChatTurn } from '../../chat.ts';

// `UserPromptSubmit.prompt_id` is the record's `promptId`, but the
// `MessageDisplay.message_id` of a text matches no id in the record, so the record
// replaces whole turns.
export const claudeReader: ChatReader = {
  hook: hookStep,
  record({ sessionId, worktree }) {
    const file = sessionFile(sessionId);
    return file ? turnsOfRecord(readFileSync(file, 'utf8'), worktree) : [];
  },
};

type Fields = Record<string, unknown>;

const commandTools = new Set(['Bash', 'PowerShell']);
const editTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export function hookStep(event: string, input: unknown): ReaderStep | undefined {
  if (!['UserPromptSubmit', 'MessageDisplay', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'].includes(event)) return undefined;
  const fields: Fields = typeof input === 'object' && input !== null ? (input as Fields) : {};
  if (fields['agent_id'] !== undefined) return undefined;
  const turn = fields['prompt_id'];
  if (typeof turn !== 'string') return { drift: `${event}.prompt_id` };
  const cwd = typeof fields['cwd'] === 'string' ? fields['cwd'] : '';

  switch (event) {
    case 'UserPromptSubmit': {
      const prompt = fields['prompt'];
      if (typeof prompt !== 'string') return { drift: 'UserPromptSubmit.prompt' };
      return { turn, change: (blocks) => [{ kind: 'user', text: prompt }, ...blocks.filter((block) => block.kind !== 'user')] };
    }
    case 'MessageDisplay': {
      const { message_id: id, index, delta } = fields;
      if (typeof id !== 'string') return { drift: 'MessageDisplay.message_id' };
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) > 100_000) return { drift: 'MessageDisplay.index' };
      if (typeof delta !== 'string') return { drift: 'MessageDisplay.delta' };
      return { turn, change: (blocks) => withPiece(blocks, id, index as number, delta) };
    }
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const { tool_name: name, tool_use_id: id, tool_input: toolInput } = fields;
      if (typeof name !== 'string') return { drift: `${event}.tool_name` };
      if (typeof id !== 'string') return { drift: `${event}.tool_use_id` };
      const result: ToolResult | undefined =
        event === 'PreToolUse' ? undefined
        : event === 'PostToolUseFailure' ? { output: typeof fields['error'] === 'string' ? fields['error'] : '', failed: true, patch: undefined }
        : toolResult(fields['tool_response']);
      const block = toolBlock(id, name, toolInput, result, cwd);
      if ('drift' in block) return block;
      return { turn, change: (blocks) => upsert(blocks, block, event === 'PreToolUse') };
    }
    default:
      return { turn, change: (blocks) => (blocks.at(-1)?.kind === 'turn-end' ? [...blocks] : [...blocks, { kind: 'turn-end' }]) };
  }
}

function withPiece(blocks: readonly ChatBlock[], id: string, index: number, delta: string): ChatBlock[] {
  const found = blocks.find((block) => block.kind === 'text' && block.id === id);
  const parts = found?.kind === 'text' ? [...found.parts] : [];
  while (parts.length <= index) parts.push('');
  parts[index] = delta;
  const block: ChatBlock = { kind: 'text', id, parts };
  return found ? blocks.map((one) => (one === found ? block : one)) : [...blocks, block];
}

function upsert(blocks: readonly ChatBlock[], block: ChatBlock, keepExisting: boolean): ChatBlock[] {
  const id = 'id' in block ? block.id : undefined;
  const at = blocks.findIndex((one) => 'id' in one && one.id === id);
  if (at < 0) return [...blocks, block];
  if (keepExisting) return [...blocks];
  return blocks.map((one, index) => (index === at ? block : one));
}

type ToolResult = { output: string; failed: boolean; patch: unknown };

function toolResult(response: unknown): ToolResult {
  if (typeof response === 'string') return { output: response, failed: false, patch: undefined };
  const fields: Fields = typeof response === 'object' && response !== null ? (response as Fields) : {};
  const out = [fields['stdout'], fields['stderr']].filter((part): part is string => typeof part === 'string' && part !== '');
  return { output: out.join('\n'), failed: fields['interrupted'] === true, patch: fields['structuredPatch'] };
}

function toolBlock(id: string, name: string, input: unknown, result: ToolResult | undefined, cwd: string): ChatBlock | { drift: string } {
  const fields: Fields = typeof input === 'object' && input !== null ? (input as Fields) : {};
  const done = result !== undefined;
  const failed = result?.failed ?? false;
  if (commandTools.has(name)) {
    const command = fields['command'];
    if (typeof command !== 'string') return { drift: `${name}.command` };
    return { kind: 'command', id, command, output: result === undefined ? null : clip(result.output), failed };
  }
  if (editTools.has(name)) {
    const path = fields['file_path'] ?? fields['notebook_path'];
    if (typeof path !== 'string') return { drift: `${name}.file_path` };
    return { kind: 'edit', id, path: shortPath(path, cwd), ...lineCounts(name, fields, result?.patch), done, failed };
  }
  return { kind: 'tool', id, name, detail: detailOf(fields), done, failed };
}

function lineCounts(name: string, input: Fields, patch: unknown): { added: number; removed: number } {
  return Array.isArray(patch) && patch.length > 0 ? patchCounts(patch) : inputCounts(name, input);
}

function patchCounts(patch: readonly unknown[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of patch) {
    const lines = typeof hunk === 'object' && hunk !== null ? (hunk as Fields)['lines'] : undefined;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (typeof line !== 'string') continue;
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) removed += 1;
    }
  }
  return { added, removed };
}

function inputCounts(name: string, input: Fields): { added: number; removed: number } {
  const edits = name === 'MultiEdit' && Array.isArray(input['edits']) ? (input['edits'] as unknown[]) : [input];
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    const fields: Fields = typeof edit === 'object' && edit !== null ? (edit as Fields) : {};
    added += lineCount(fields[name === 'Write' ? 'content' : name === 'NotebookEdit' ? 'new_source' : 'new_string']);
    removed += lineCount(fields['old_string']);
  }
  return { added, removed };
}

function lineCount(text: unknown): number {
  if (typeof text !== 'string' || text === '') return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

export function detailOf(input: Fields): string {
  for (const key of ['description', 'file_path', 'path', 'pattern', 'url', 'query', 'skill', 'subagent_type', 'prompt']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() !== '') {
      const line = value.trim().split(/\r?\n/)[0] ?? '';
      return line.length > 120 ? `${line.slice(0, 120)}…` : line;
    }
  }
  return '';
}

function shortPath(path: string, cwd: string): string {
  if (cwd === '' || !isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel !== '' && rel.split(sep)[0] !== '..' && !isAbsolute(rel) ? rel.replaceAll('\\', '/') : path;
}

// Claude Code keeps each session at <config>/projects/<folder key>/<session id>.jsonl.
// The session id is a UUID, so Primum looks in every folder rather than rebuild the key.
export function sessionFile(sessionId: string): string | undefined {
  const projects = join(process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude'), 'projects');
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return undefined;
  }
  return folders.map((folder) => join(projects, folder, `${sessionId}.jsonl`)).find((file) => existsSync(file));
}

export function turnsOfRecord(text: string, worktree: string): ChatTurn[] | { drift: string } {
  const turns: ChatTurn[] = [];
  let turn: ChatTurn | undefined;
  for (const line of text.split('\n')) {
    const entry = parseLine(line);
    if (!entry || entry['isSidechain'] === true || entry['isMeta'] === true) continue;
    const message: Fields = typeof entry['message'] === 'object' && entry['message'] !== null ? (entry['message'] as Fields) : {};
    const content = message['content'];
    if (entry['type'] === 'user') {
      const promptId = entry['promptId'];
      if (typeof promptId === 'string' && promptId !== turn?.id && typeof content === 'string') {
        turn = { id: promptId, blocks: [] };
        turns.push(turn);
      }
      if (!turn) continue;
      if (typeof content === 'string') {
        const prompt = promptText(content);
        if (prompt !== undefined) turn.blocks.push({ kind: 'user', text: prompt });
        continue;
      }
      if (!Array.isArray(content)) return { drift: 'user.content' };
      for (const item of content as unknown[]) {
        const fields: Fields = typeof item === 'object' && item !== null ? (item as Fields) : {};
        if (fields['type'] === 'tool_result') {
          const id = fields['tool_use_id'];
          const at = turn.blocks.findIndex((block) => 'id' in block && block.id === id);
          const call = turn.blocks[at];
          if (call) turn.blocks[at] = finish(call, recordResult(entry['toolUseResult'], fields));
        } else if (fields['type'] === 'text') {
          const said = fields['text'];
          if (typeof said === 'string' && !said.startsWith('[Request interrupted')) turn.blocks.push({ kind: 'user', text: said });
        } else if (fields['type'] !== 'image') {
          return { drift: `user:${kindName(fields['type'])}` };
        }
      }
    } else if (entry['type'] === 'assistant') {
      if (!turn) continue;
      if (!Array.isArray(content)) return { drift: 'assistant.content' };
      for (const item of content as unknown[]) {
        const fields: Fields = typeof item === 'object' && item !== null ? (item as Fields) : {};
        if (fields['type'] === 'text' && typeof fields['text'] === 'string') {
          turn.blocks.push({ kind: 'text', id: String(entry['uuid'] ?? turn.blocks.length), parts: [fields['text']] });
        } else if (fields['type'] === 'tool_use') {
          const { id, name, input } = fields;
          if (typeof id !== 'string' || typeof name !== 'string') return { drift: 'assistant:tool_use' };
          const block = toolBlock(id, name, input, undefined, worktree);
          if ('drift' in block) return block;
          turn.blocks.push(block);
        } else if (fields['type'] !== 'thinking' && fields['type'] !== 'redacted_thinking') {
          return { drift: `assistant:${kindName(fields['type'])}` };
        }
      }
    } else if (entry['type'] === 'system' && entry['subtype'] === 'turn_duration' && turn) {
      if (turn.blocks.at(-1)?.kind !== 'turn-end') turn.blocks.push({ kind: 'turn-end' });
    }
  }
  return turns;
}

function parseLine(line: string): Fields | undefined {
  if (line.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Fields) : undefined;
  } catch {
    // The last line can be half written.
    return undefined;
  }
}

// A typed `/command args` is kept in tags; what it printed is not the user's.
function promptText(content: string): string | undefined {
  if (content.startsWith('<local-command-')) return undefined;
  const name = /<command-name>([^<]*)<\/command-name>/.exec(content)?.[1];
  if (name === undefined) return content;
  const args = /<command-args>([^<]*)<\/command-args>/.exec(content)?.[1] ?? '';
  return args === '' ? name : `${name} ${args}`;
}

function recordResult(toolUseResult: unknown, item: Fields): ToolResult {
  const failed = item['is_error'] === true;
  if (typeof toolUseResult === 'object' && toolUseResult !== null) {
    const result = toolResult(toolUseResult);
    return { ...result, failed: failed || result.failed };
  }
  const content = item['content'];
  const output = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: unknown) => (typeof part === 'object' && part !== null && typeof (part as Fields)['text'] === 'string' ? (part as Fields)['text'] : '')).join('\n')
      : '';
  return { output, failed, patch: undefined };
}

function finish(call: ChatBlock, result: ToolResult): ChatBlock {
  switch (call.kind) {
    case 'command':
      return { ...call, output: clip(result.output), failed: result.failed };
    case 'edit': {
      const patched = Array.isArray(result.patch) && result.patch.length > 0 ? patchCounts(result.patch) : {};
      return { ...call, ...patched, done: true, failed: result.failed };
    }
    case 'tool':
      return { ...call, done: true, failed: result.failed };
    default:
      return call;
  }
}

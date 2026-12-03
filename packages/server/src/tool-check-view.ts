import { isRecord, isText, parseAll } from './parse-kit.ts';

// What the Tool check page shows: `GET /tools` gives one row for each tool Primum needs, and
// what Primum changes on this machine. The server builds it in tool-check.ts and writes every
// text; the window parses it below and shows it as it is.

export const toolStates = ['ready', 'missing', 'too-old', 'signed-out', 'off-path'] as const;
export type ToolState = (typeof toolStates)[number];

// `id`: `git`, `primum`, an Agent module's id, or a git host CLI's name, which
// `primum sign-in <id>` takes. `version`: the number the tool prints; null when Primum could
// not read one. `text`: what is wrong and how to fix it, or what works. `command`: a command
// the user copies (install, update, or the PATH line). `fix`: the button the row offers, a
// Command the page runs.
export type ToolRow = {
  id: string;
  name: string;
  version: string | null;
  state: ToolState;
  text: string | null;
  command: string | null;
  fix: 'sign-in' | 'path-add' | null;
};

// `changes`: one plain sentence each for what Primum changes on this machine.
export type ToolCheck = { rows: ToolRow[]; changes: string[] };

const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

function parseRow(value: unknown): ToolRow | undefined {
  if (!isRecord(value)) return undefined;
  const { id, name, version, state, text, command, fix } = value;
  const known = toolStates.find((one) => one === state);
  const fixOk = fix === null || fix === 'sign-in' || fix === 'path-add';
  return isText(id) && isText(name) && isTextOrNull(version) && known && isTextOrNull(text) && isTextOrNull(command) && fixOk
    ? { id, name, version, state: known, text, command, fix }
    : undefined;
}

export function parseToolCheck(value: unknown): ToolCheck | undefined {
  if (!isRecord(value)) return undefined;
  const rows = parseAll(value['rows'], parseRow);
  const changes = parseAll(value['changes'], (item) => (isText(item) ? item : undefined));
  return rows && changes ? { rows, changes } : undefined;
}

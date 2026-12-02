const bom = '﻿';
const maxDepth = 200;

type StringNode = { kind: 'string'; start: number; end: number; value: string };
type OtherNode = { kind: 'other'; start: number; end: number };
type ArrayNode = { kind: 'array'; start: number; end: number; items: Node[] };
type ObjectNode = { kind: 'object'; start: number; end: number; members: Member[] };
type Node = StringNode | OtherNode | ArrayNode | ObjectNode;
type Member = { key: string; keyStart: number; value: Node };

class Unreadable extends Error {}

const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const word = /true|false|null/y;

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

function parseDocument(text: string): ObjectNode {
  let pos = text.startsWith(bom) ? 1 : 0;

  function fail(offset: number, message: string): never {
    throw new Unreadable(`line ${lineAt(text, offset)}: ${message}`);
  }

  function skip(): void {
    for (;;) {
      const c = text[pos];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        pos++;
      } else if (c === '/') {
        const next = text[pos + 1];
        if (next === '/') {
          pos += 2;
          while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') pos++;
        } else if (next === '*') {
          const close = text.indexOf('*/', pos + 2);
          if (close < 0) fail(pos, 'a /* comment is not closed');
          pos = close + 2;
        } else {
          fail(pos, 'a / must start a comment');
        }
      } else {
        return;
      }
    }
  }

  function readString(): StringNode {
    const start = pos;
    pos++;
    for (;;) {
      const c = text[pos];
      if (c === undefined || c === '\n' || c === '\r') fail(start, 'a string is not closed');
      if (c === '"') {
        pos++;
        break;
      }
      if (c < ' ') fail(pos, 'a string holds a raw control character');
      if (c === '\\') {
        const escape = text[pos + 1];
        if (escape !== undefined && '"\\/bfnrt'.includes(escape)) pos += 2;
        else if (escape === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(pos + 2, pos + 6))) pos += 6;
        else fail(pos, 'a string has a bad escape');
      } else {
        pos++;
      }
    }
    return { kind: 'string', start, end: pos, value: JSON.parse(text.slice(start, pos)) as string };
  }

  function readValue(depth: number): Node {
    const c = text[pos];
    if (c === undefined) fail(pos, 'the file ends where a value is expected');
    if (depth > maxDepth) fail(pos, 'the values are nested too deeply');
    if (c === '{') return readObject(depth);
    if (c === '[') return readArray(depth);
    if (c === '"') return readString();
    const start = pos;
    const pattern = c === '-' || (c >= '0' && c <= '9') ? number : word;
    pattern.lastIndex = pos;
    const found = pattern.exec(text);
    if (!found) fail(pos, `a value is expected, not ${JSON.stringify(c)}`);
    pos += found[0].length;
    return { kind: 'other', start, end: pos };
  }

  function readObject(depth: number): ObjectNode {
    const start = pos;
    const members: Member[] = [];
    pos++;
    for (;;) {
      skip();
      const c = text[pos];
      if (c === undefined) fail(start, 'a { is not closed');
      if (c === '}') {
        pos++;
        return { kind: 'object', start, end: pos, members };
      }
      if (c !== '"') fail(pos, 'a property name in quotes is expected');
      const key = readString();
      skip();
      if (pos >= text.length) fail(start, 'a { is not closed');
      if (text[pos] !== ':') fail(key.end, 'a colon is missing');
      pos++;
      skip();
      const value = readValue(depth + 1);
      members.push({ key: key.value, keyStart: key.start, value });
      skip();
      const next = text[pos];
      if (next === undefined) fail(start, 'a { is not closed');
      if (next === ',') pos++;
      else if (next !== '}') fail(value.end, 'a comma or } is missing');
    }
  }

  function readArray(depth: number): ArrayNode {
    const start = pos;
    const items: Node[] = [];
    pos++;
    for (;;) {
      skip();
      const c = text[pos];
      if (c === undefined) fail(start, 'a [ is not closed');
      if (c === ']') {
        pos++;
        return { kind: 'array', start, end: pos, items };
      }
      const item = readValue(depth + 1);
      items.push(item);
      skip();
      const next = text[pos];
      if (next === undefined) fail(start, 'a [ is not closed');
      if (next === ',') pos++;
      else if (next !== ']') fail(item.end, 'a comma or ] is missing');
    }
  }

  skip();
  if (pos >= text.length) fail(pos, 'the file holds no object');
  if (text[pos] !== '{') fail(pos, 'the top level must be an object');
  const root = readObject(1);
  skip();
  if (pos < text.length) fail(pos, 'there is text after the closing }');
  return root;
}

function indentOf(text: string, offset: number): string {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? '';
}

const insertAt = (text: string, offset: number, inserted: string): string => text.slice(0, offset) + inserted + text.slice(offset);

const spansLines = (text: string, from: number, to: number): boolean => text.slice(from, to).includes('\n');

export type NoteEdit = { kind: 'added'; text: string } | { kind: 'present' } | { kind: 'unreadable'; problem: string };

// Adds `path` to the top-level `instructions` list of a JSONC config, keeping every other byte.
export function addInstruction(text: string, path: string): NoteEdit {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const quoted = JSON.stringify(path);
  if (/^﻿?[ \t\r\n]*$/.test(text)) {
    return { kind: 'added', text: `${text.startsWith(bom) ? bom : ''}{${eol}  "instructions": [${quoted}]${eol}}${eol}` };
  }
  let root: ObjectNode;
  try {
    root = parseDocument(text);
  } catch (error) {
    if (error instanceof Unreadable) return { kind: 'unreadable', problem: error.message };
    throw error;
  }
  const found = root.members.filter((member) => member.key === 'instructions');
  const [first, second] = found;
  if (second) return { kind: 'unreadable', problem: `line ${lineAt(text, second.keyStart)}: instructions appears twice` };
  if (first) return addToList(text, first.value, quoted, path, eol);
  return { kind: 'added', text: addMember(text, root, quoted, eol) };
}

function addToList(text: string, list: Node, quoted: string, path: string, eol: string): NoteEdit {
  if (list.kind !== 'array') return { kind: 'unreadable', problem: `line ${lineAt(text, list.start)}: instructions must be a list` };
  if (list.items.some((item) => item.kind === 'string' && item.value === path)) return { kind: 'present' };
  const last = list.items.at(-1);
  if (!last) return { kind: 'added', text: insertAt(text, list.start + 1, quoted) };
  const lead = spansLines(text, list.start, last.start) ? `,${eol}${indentOf(text, last.start)}` : ', ';
  return { kind: 'added', text: insertAt(text, last.end, lead + quoted) };
}

function addMember(text: string, root: ObjectNode, quoted: string, eol: string): string {
  const member = `"instructions": [${quoted}]`;
  const last = root.members.at(-1);
  if (!last) {
    const tail = spansLines(text, root.start, root.end) ? '' : eol;
    return insertAt(text, root.start + 1, `${eol}  ${member}${tail}`);
  }
  const lead = spansLines(text, root.start, last.keyStart) ? `,${eol}${indentOf(text, last.keyStart)}` : ', ';
  return insertAt(text, last.value.end, lead + member);
}

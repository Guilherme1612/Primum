// What the Files page reads and saves. The server builds it in files.ts; the window
// parses it with the functions below.
//
// A folder is the Thread worktree of a Live thread (`/threads/<id>/...`), or the Main
// checkout of a Project (`/projects/<id>/...`), which is read-only.
//   GET  .../files              -> FileList
//   GET  .../file?path=<path>   -> FileRead
//   POST /threads/<id>/file     {path, text, version} -> FileSaved
//   GET  /threads/<id>/diff     -> ThreadDiff
// A <path> is relative to the folder, with `/` between its parts.

import { isCount, isRecord, isText, parseAll } from './parse-kit.ts';

export type FolderKind = 'thread' | 'project';

export type FolderRef = { kind: FolderKind; id: number };

// `files`: every tracked file, and every untracked file that git does not ignore, sorted.
// `more`: how many files did not fit in the list.
export type FileList = { editable: boolean; files: string[]; more: number };

// `version` names the bytes that were read; a save sends it back, so a file that changed
// on disk in the meantime is not overwritten.
export type FileContent =
  | { kind: 'text'; text: string; version: string }
  | { kind: 'binary' }
  | { kind: 'too-large'; bytes: number };

export type FileRead = { path: string; content: FileContent };

export type FileSaved = { path: string; version: string };

export type DiffLine = { kind: 'context' | 'added' | 'removed'; text: string };

export type DiffHunk = { header: string; lines: DiffLine[] };

// `note`: why the file shows no lines, such as a binary file.
export type DiffFile = {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  hunks: DiffHunk[];
  note: string | null;
};

// The changes of a Thread against its Base branch: its commits, its uncommitted changes,
// and its new untracked files.
export type ThreadDiff = { threadId: number; base: string; files: DiffFile[] };

// The largest file the Files page opens or saves, and the most lines a diff shows.
export const fileMostBytes = 1024 * 1024;
export const diffLinesMost = 20_000;

export function parseFileList(value: unknown): FileList | undefined {
  if (!isRecord(value)) return undefined;
  const { editable, files, more } = value;
  const list = parseAll(files, (item) => (isText(item) ? item : undefined));
  return typeof editable === 'boolean' && list && isCount(more) ? { editable, files: list, more } : undefined;
}

function parseContent(value: unknown): FileContent | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, text, version, bytes } = value;
  if (kind === 'text') return isText(text) && isText(version) ? { kind, text, version } : undefined;
  if (kind === 'binary') return { kind };
  if (kind === 'too-large') return isCount(bytes) ? { kind, bytes } : undefined;
  return undefined;
}

export function parseFileRead(value: unknown): FileRead | undefined {
  if (!isRecord(value) || !isText(value['path'])) return undefined;
  const content = parseContent(value['content']);
  return content ? { path: value['path'], content } : undefined;
}

export function parseFileSaved(value: unknown): FileSaved | undefined {
  if (!isRecord(value)) return undefined;
  const { path, version } = value;
  return isText(path) && isText(version) ? { path, version } : undefined;
}

function parseLine(value: unknown): DiffLine | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, text } = value;
  return (kind === 'context' || kind === 'added' || kind === 'removed') && isText(text) ? { kind, text } : undefined;
}

function parseHunk(value: unknown): DiffHunk | undefined {
  if (!isRecord(value) || !isText(value['header'])) return undefined;
  const lines = parseAll(value['lines'], parseLine);
  return lines ? { header: value['header'], lines } : undefined;
}

function parseDiffFile(value: unknown): DiffFile | undefined {
  if (!isRecord(value)) return undefined;
  const { path, oldPath, status, note } = value;
  if (!isText(path) || !(oldPath === null || isText(oldPath)) || !(note === null || isText(note))) return undefined;
  if (status !== 'added' && status !== 'modified' && status !== 'deleted' && status !== 'renamed') return undefined;
  const hunks = parseAll(value['hunks'], parseHunk);
  return hunks ? { path, oldPath, status, hunks, note } : undefined;
}

export function parseThreadDiff(value: unknown): ThreadDiff | undefined {
  if (!isRecord(value)) return undefined;
  const { threadId, base } = value;
  const files = parseAll(value['files'], parseDiffFile);
  return isCount(threadId) && isText(base) && files ? { threadId, base, files } : undefined;
}

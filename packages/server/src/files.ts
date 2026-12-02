import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  diffLinesMost, fileMostBytes, type DiffFile, type DiffHunk, type FileContent, type FileList, type FileRead, type FileSaved, type FolderRef,
  type ThreadDiff,
} from './files-view.ts';
import { branchRef, gitIn, type Git } from './git.ts';
import { replaceFile } from './home.ts';
import type { Answer } from './http.ts';
import { Stop, type Deps, type Parsed } from './outcome.ts';
import { isFolder } from './project.ts';
import type { Project, Thread } from './store.ts';
import { isInside } from './thread.ts';

// Reading and saving the files of a Thread worktree, and reading the Main checkout. These
// are reads, and a save is not a Command: no file content reaches the log.

declare const insideMark: unique symbol;

// A path that names a file inside a folder, also after every link on the way is resolved,
// and never a file of a `.git` folder. Only `insidePath` makes one.
export type InsidePath = { readonly rel: string; readonly real: string; readonly [insideMark]: true };

const pathMost = 4096;
const listMost = 50_000;
const diffFilesMost = 2_000;

// Windows drops the dots and spaces at the end of a name, so `.git.` opens `.git`.
const isGitName = (part: string) => part.replace(/[. ]+$/, '').toLowerCase() === '.git';

// `root` is the real path of the folder. A path from the window is untrusted: this is
// the one place that checks it.
export function insidePath(root: string, given: unknown): Parsed<InsidePath> {
  const refused = (why: string): Parsed<InsidePath> => ({ ok: false, problem: `Primum opens only a file inside the folder: ${why}` });
  if (typeof given !== 'string' || given === '' || given.length > pathMost) return refused('the path is empty or too long.');
  if (/[\x00-\x1f\x7f]/.test(given)) return refused('the path holds a control character.');
  if (given.includes('\\')) return refused(`give ${given} with / between its parts.`);
  if (given.startsWith('/') || /^[A-Za-z]:/.test(given) || (process.platform === 'win32' && given.includes(':'))) {
    return refused(`${given} is not a path inside the folder.`);
  }
  const parts = given.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return refused(`${given} has an empty, . or .. part.`);
  if (parts.some(isGitName)) return refused(`${given} is in a .git folder, which belongs to git.`);
  let real: string;
  try {
    real = realpathSync.native(join(root, ...parts));
  } catch {
    return { ok: false, problem: `There is no file ${given}.` };
  }
  const rel = relative(root, real);
  if (rel === '' || !isInside(real, root)) return refused(`${given} is a link that points outside it.`);
  if (rel.split(sep).some(isGitName)) return refused(`${given} is in a .git folder, which belongs to git.`);
  if (!statSync(real).isFile()) return { ok: false, problem: `${given} is not a file.` };
  return { ok: true, params: { rel: given, real } as InsidePath };
}

type Folder = { root: string; git: Git; project: Project; thread: Thread | null };

function failed(status: number, error: string): Answer {
  return { status, body: { error } };
}

function folderOf(deps: Deps, where: FolderRef): Folder | Answer {
  if (where.kind === 'project') {
    const project = deps.store.projectById(where.id);
    if (!project) return failed(404, `There is no Project ${where.id}.`);
    if (!isFolder(project.path)) return failed(404, `The Main checkout of ${project.name} is gone: ${project.path}`);
    return { root: realpathSync.native(project.path), git: gitIn(deps, project.path), project, thread: null };
  }
  const thread = deps.store.threadById(where.id);
  const project = thread && deps.store.projectById(thread.projectId);
  if (!thread || !project) return failed(404, `There is no Thread ${where.id}.`);
  if (thread.state === 'archived') return failed(409, `The Thread ${thread.id} is archived; its Thread worktree is gone.`);
  if (!isFolder(thread.worktree)) return failed(404, `The Thread worktree of the Thread ${thread.id} is gone: ${thread.worktree}`);
  return { root: realpathSync.native(thread.worktree), git: gitIn(deps, thread.worktree), project, thread };
}

// A failed git call answers 502 with its first error line.
async function answer(deps: Deps, where: FolderRef, read: (folder: Folder) => Promise<Answer>): Promise<Answer> {
  const folder = folderOf(deps, where);
  if ('status' in folder) return folder;
  try {
    return await read(folder);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    return failed(502, 'message' in error.outcome ? error.outcome.message : 'git failed.');
  }
}

function zeroList(text: string): string[] {
  return text.split('\0').filter((path) => path !== '');
}

export function fileList(deps: Deps, where: FolderRef): Promise<Answer> {
  return answer(deps, where, async ({ git, thread }) => {
    const deleted = new Set(zeroList(await git.run(['ls-files', '-z', '--deleted'])));
    const listed = zeroList(await git.run(['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
    // An untracked folder that ends in `/` is a nested repo or worktree; the list skips it.
    const files = [...new Set(listed)].filter((path) => !path.endsWith('/') && !deleted.has(path)).sort();
    const list: FileList = { editable: thread !== null, files: files.slice(0, listMost), more: Math.max(0, files.length - listMost) };
    return { status: 200, body: list };
  });
}

function versionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function contentOf(path: InsidePath): FileContent {
  const bytes = statSync(path.real).size;
  if (bytes > fileMostBytes) return { kind: 'too-large', bytes };
  const buffer = readFileSync(path.real);
  if (buffer.length > fileMostBytes) return { kind: 'too-large', bytes: buffer.length };
  // git's own test: a NUL byte near the start makes a file binary.
  if (buffer.subarray(0, 8000).includes(0)) return { kind: 'binary' };
  try {
    // `ignoreBOM` keeps a byte order mark in the text, so a save writes it back.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    return { kind: 'text', text, version: versionOf(buffer) };
  } catch {
    return { kind: 'binary' };
  }
}

export function readFile(deps: Deps, where: FolderRef, given: string | null): Promise<Answer> {
  return answer(deps, where, async ({ root }) => {
    const path = insidePath(root, given);
    if (!path.ok) return failed(400, path.problem);
    const read: FileRead = { path: path.params.rel, content: contentOf(path.params) };
    return { status: 200, body: read };
  });
}

type SaveRequest = { path: string; text: string; version: string };

function parseSave(value: unknown): SaveRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, text, version } = value as Record<string, unknown>;
  return typeof path === 'string' && typeof text === 'string' && typeof version === 'string' ? { path, text, version } : undefined;
}

export function saveFile(deps: Deps, where: FolderRef, body: unknown): Promise<Answer> {
  return answer(deps, where, async ({ root, thread }) => {
    if (thread === null) return failed(403, 'The Main checkout is read-only: Primum never changes it. Edit the file in a Thread worktree.');
    const save = parseSave(body);
    if (!save) return failed(400, 'expected {path, text, version}');
    const path = insidePath(root, save.path);
    if (!path.ok) return failed(400, path.problem);
    const bytes = Buffer.from(save.text, 'utf8');
    if (bytes.length > fileMostBytes) return failed(413, `Primum saves a file of ${fileMostBytes / 1024 / 1024} MB at most.`);
    const now = statSync(path.params.real).size <= fileMostBytes ? versionOf(readFileSync(path.params.real)) : null;
    if (now !== save.version) {
      return failed(409, `${path.params.rel} changed on disk after you opened it, so Primum did not save it. Open it again to see the new text.`);
    }
    replaceFile(path.params.real, bytes);
    deps.log.write({ event: 'file-save', thread: thread.id, bytes: bytes.length });
    const saved: FileSaved = { path: path.params.rel, version: versionOf(bytes) };
    return { status: 200, body: saved };
  });
}

const diffOptions = ['--no-color', '--no-ext-diff', '--no-textconv', '--find-renames'] as const;

export function threadDiff(deps: Deps, threadId: number): Promise<Answer> {
  return answer(deps, { kind: 'thread', id: threadId }, async ({ root, git, project, thread }) => {
    if (thread === null) return failed(404, `There is no Thread ${threadId}.`);
    const base = await branchRef(git, project, thread.baseBranch);
    if (base === null) return failed(409, `There is no branch ${thread.baseBranch} to compare the Thread ${thread.id} with.`);
    const since = await git.attempt(['merge-base', base, 'HEAD']);
    if (since.kind === 'failed') return failed(409, `The Thread ${thread.id} has no commit in common with ${thread.baseBranch}.`);
    const commit = since.stdout.trim();
    const tracked = trackedDiff(
      await git.run(['diff', ...diffOptions, '--numstat', '-z', commit, '--']),
      await git.run(['diff', ...diffOptions, commit, '--']),
    );
    if (!tracked) return failed(502, 'Primum could not read the diff that git gave.');
    const untracked = zeroList(await git.run(['ls-files', '-z', '--others', '--exclude-standard'])).filter((path) => !path.endsWith('/'));
    const pathOf = (entry: DiffFile | string) => (typeof entry === 'string' ? entry : entry.path);
    const files = [...tracked, ...untracked].sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : pathOf(a) > pathOf(b) ? 1 : 0));
    const diff: ThreadDiff = { threadId: thread.id, base: thread.baseBranch, files: withinLineLimit(root, files.slice(0, diffFilesMost)) };
    return { status: 200, body: diff };
  });
}

// `--numstat -z` names each file without quoting (a rename as an empty name, then the old
// and the new path); the patch lists the same files in the same order.
function trackedDiff(numstat: string, patch: string): DiffFile[] | undefined {
  const named: { path: string; oldPath: string | null }[] = [];
  const parts = numstat.split('\0');
  for (let index = 0; index < parts.length; index++) {
    const entry = /^(?:\d+|-)\t(?:\d+|-)\t(.*)$/s.exec(parts[index] ?? '');
    if (!entry) continue;
    if (entry[1] !== '') named.push({ path: entry[1] ?? '', oldPath: null });
    else {
      const oldPath = parts[++index] ?? '';
      named.push({ path: parts[++index] ?? '', oldPath });
    }
  }
  const sections = patch.split(/^(?=diff --git )/m).filter((section) => section.startsWith('diff --git '));
  if (sections.length !== named.length) return undefined;
  return sections.map((section, index) => ({ ...(named[index] ?? { path: '', oldPath: null }), ...readSection(section) }));
}

function readSection(section: string): Pick<DiffFile, 'status' | 'hunks' | 'note'> {
  let status: DiffFile['status'] = 'modified';
  let note: string | null = null;
  const hunks: DiffHunk[] = [];
  for (const raw of section.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const hunk = hunks.at(-1);
    if (line.startsWith('@@')) hunks.push({ header: line, lines: [] });
    else if (hunk) {
      const sign = line[0];
      if (sign === ' ') hunk.lines.push({ kind: 'context', text: line.slice(1) });
      else if (sign === '+') hunk.lines.push({ kind: 'added', text: line.slice(1) });
      else if (sign === '-') hunk.lines.push({ kind: 'removed', text: line.slice(1) });
    } else if (line.startsWith('new file mode')) status = 'added';
    else if (line.startsWith('deleted file mode')) status = 'deleted';
    else if (line.startsWith('rename from ')) status = 'renamed';
    else if (line.startsWith('Binary files ')) note = 'A binary file.';
  }
  return { status, hunks, note };
}

const tooLarge = 'Too large to show here.';

function addedFile(root: string, path: string): DiffFile {
  const file: DiffFile = { path, oldPath: null, status: 'added', hunks: [], note: null };
  const inside = insidePath(root, path);
  if (!inside.ok) return { ...file, note: inside.problem };
  const content = contentOf(inside.params);
  if (content.kind === 'binary') return { ...file, note: 'A binary file.' };
  if (content.kind === 'too-large') return { ...file, note: tooLarge };
  const lines = content.text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return file;
  return { ...file, hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: lines.map((text) => ({ kind: 'added', text })) }] };
}

const lineCount = (file: DiffFile) => file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);

// A string names an untracked file. Primum stops reading them when the ones it read hold as
// many lines as the diff shows, as an untracked build folder can hold many.
function withinLineLimit(root: string, entries: (DiffFile | string)[]): DiffFile[] {
  let left = diffLinesMost;
  let readLeft = diffLinesMost;
  return entries.map((entry) => {
    let file: DiffFile;
    if (typeof entry !== 'string') file = entry;
    else if (readLeft <= 0) file = { path: entry, oldPath: null, status: 'added', hunks: [], note: tooLarge };
    else {
      file = addedFile(root, entry);
      readLeft -= lineCount(file);
    }
    const lines = lineCount(file);
    if (lines <= left) {
      left -= lines;
      return file;
    }
    return { ...file, hunks: [], note: tooLarge };
  });
}

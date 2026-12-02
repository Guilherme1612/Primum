import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parseFileList, parseFileRead, parseFileSaved, parseThreadDiff, type DiffFile, type FileRead } from '../src/files-view.ts';
import { makeSandbox, type Sandbox } from './harness.ts';

let sandbox: Sandbox;

beforeEach(() => {
  sandbox = makeSandbox();
});

afterEach(async () => {
  await sandbox.cleanUp();
});

type Setup = { main: string; worktree: string };

// A Project whose default branch holds readme.md and src/app.ts, and one Thread on it.
async function setUp(): Promise<Setup> {
  await sandbox.startServer();
  const clone = sandbox.clone('app');
  mkdirSync(join(clone, 'src'));
  writeFileSync(join(clone, 'readme.md'), 'one\ntwo\nthree\n');
  writeFileSync(join(clone, 'src', 'app.ts'), 'export const app = 1;\n');
  sandbox.git(clone, ['add', '-A']);
  sandbox.git(clone, ['commit', '-q', '-m', 'files']);
  sandbox.git(clone, ['push', '-q', 'origin', 'main']);
  expect((await sandbox.primum(['project', 'add', clone])).exitCode).toBe(0);
  const started = await sandbox.primum(['thread', 'new', 'app', '--agent', 'fake', '--title', 'Files work']);
  expect(started.exitCode).toBe(0);
  return { main: realpathSync.native(clone), worktree: join(realpathSync.native(sandbox.home), 'worktrees', 'app', 'files-work') };
}

async function server(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const { port, token } = JSON.parse(readFileSync(join(sandbox.home, 'run.json'), 'utf8')) as { port: number; token: string };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const fileUrl = (folder: string, path: string) => `${folder}/file?path=${encodeURIComponent(path)}`;

async function read(folder: string, path: string): Promise<FileRead> {
  const got = await server(fileUrl(folder, path));
  expect(got.status).toBe(200);
  const parsed = parseFileRead(got.body);
  if (!parsed) throw new Error(`Not a file read: ${JSON.stringify(got.body)}`);
  return parsed;
}

async function versionOf(folder: string, path: string): Promise<string> {
  const { content } = await read(folder, path);
  if (content.kind !== 'text') throw new Error(`${path} is not text.`);
  return content.version;
}

describe('the path guard', () => {
  test('refuses every path that leaves the folder or enters .git, and reads none of them', async () => {
    const { worktree, main } = await setUp();
    const outside = join(sandbox.repos, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE SECRET');
    // A junction needs no admin rights on Windows; elsewhere it is a plain folder link.
    symlinkSync(outside, join(worktree, 'link'), 'junction');
    const attempts = [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      '..',
      'src/./app.ts',
      'src//app.ts',
      join(outside, 'secret.txt'),
      '/etc/passwd',
      'C:/Windows/win.ini',
      'C:secret.txt',
      '..\\outside\\secret.txt',
      'src\\app.ts',
      'link/secret.txt',
      '.git',
      '.git/config',
      '.GIT/config',
      '.git./config',
      'src/.git/config',
      'readme.md\u0000.txt',
      '',
    ];
    for (const folder of ['/threads/1', '/projects/1']) {
      for (const path of attempts) {
        const got = await server(fileUrl(folder, path));
        expect({ path, folder, status: got.status }).toEqual({ path, folder, status: 400 });
        expect(JSON.stringify(got.body)).not.toContain('OUTSIDE SECRET');
      }
    }
    // The Main checkout's own .git folder is a folder, not a file that points away.
    expect(existsSync(join(main, '.git', 'config'))).toBe(true);

    for (const path of ['link/secret.txt', '../outside/secret.txt', '.git/config', 'src\\app.ts']) {
      const saved = await server('/threads/1/file', { path, text: 'overwritten', version: 'x' });
      expect({ path, status: saved.status }).toEqual({ path, status: 400 });
    }
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE SECRET');
  });

  test('takes a link that stays inside the folder, and a missing file gets its own answer', async () => {
    const { worktree } = await setUp();
    symlinkSync(join(worktree, 'src'), join(worktree, 'inner'), 'junction');

    const linked = await read('/threads/1', 'inner/app.ts');
    expect(linked.content).toMatchObject({ kind: 'text', text: 'export const app = 1;\n' });

    const missing = await server(fileUrl('/threads/1', 'src/gone.ts'));
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'There is no file src/gone.ts.' });
    const folder = await server(fileUrl('/threads/1', 'src'));
    expect(folder.body).toEqual({ error: 'src is not a file.' });
  });
});

describe('the file list', () => {
  test('holds tracked and untracked files, and no ignored, deleted or nested repo files', async () => {
    const { worktree } = await setUp();
    writeFileSync(join(worktree, '.gitignore'), 'build/\n');
    mkdirSync(join(worktree, 'build'));
    writeFileSync(join(worktree, 'build', 'out.js'), 'ignored');
    writeFileSync(join(worktree, 'notes.txt'), 'new');
    sandbox.git(worktree, ['rm', '-q', '--cached', 'readme.md']);
    writeFileSync(join(worktree, 'readme.md'), 'still here, untracked now\n');
    sandbox.git(worktree, ['rm', '-q', 'src/app.ts']);
    const nested = join(worktree, 'nested');
    mkdirSync(nested);
    sandbox.git(nested, ['init', '-q']);
    writeFileSync(join(nested, 'inner.txt'), 'nested');

    const got = await server('/threads/1/files');
    expect(got.status).toBe(200);
    expect(parseFileList(got.body)).toEqual({ editable: true, files: ['.gitignore', 'notes.txt', 'readme.md'], more: 0 });
  });

  test('of the Main checkout is not editable', async () => {
    await setUp();
    const got = await server('/projects/1/files');
    expect(parseFileList(got.body)).toEqual({ editable: false, files: ['readme.md', 'src/app.ts'], more: 0 });
  });

  test('of an archived Thread is refused, and a Thread that does not exist is not found', async () => {
    await setUp();
    expect((await sandbox.primum(['thread', 'archive', '1'])).exitCode).toBe(0);
    expect((await server('/threads/1/files')).status).toBe(409);
    expect((await server('/threads/9/files')).status).toBe(404);
  });
});

describe('reading a file', () => {
  test('gives text with its version, and says when a file is binary or too large', async () => {
    const { worktree } = await setUp();
    writeFileSync(join(worktree, 'crlf.txt'), '\ufeffa\r\nb\r\n');
    writeFileSync(join(worktree, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(worktree, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    writeFileSync(join(worktree, 'big.log'), 'x'.repeat(1024 * 1024 + 1));

    expect((await read('/threads/1', 'crlf.txt')).content).toMatchObject({ kind: 'text', text: '\ufeffa\r\nb\r\n' });
    expect((await read('/threads/1', 'image.png')).content).toEqual({ kind: 'binary' });
    expect((await read('/threads/1', 'latin.txt')).content).toEqual({ kind: 'binary' });
    expect((await read('/threads/1', 'big.log')).content).toEqual({ kind: 'too-large', bytes: 1024 * 1024 + 1 });
    expect((await read('/projects/1', 'readme.md')).content).toMatchObject({ kind: 'text', text: 'one\ntwo\nthree\n' });
  });
});

describe('saving a file', () => {
  test('writes the Thread worktree file, keeps its line ends, and logs no content', async () => {
    const { worktree } = await setUp();
    writeFileSync(join(worktree, 'crlf.txt'), 'a\r\nb\r\n');
    const version = await versionOf('/threads/1', 'crlf.txt');

    const saved = await server('/threads/1/file', { path: 'crlf.txt', text: 'a\r\nb SECRET EDIT\r\n', version });
    expect(saved.status).toBe(200);
    expect(parseFileSaved(saved.body)?.path).toBe('crlf.txt');
    expect(readFileSync(join(worktree, 'crlf.txt'), 'utf8')).toBe('a\r\nb SECRET EDIT\r\n');
    expect(await versionOf('/threads/1', 'crlf.txt')).toBe(parseFileSaved(saved.body)?.version);

    const logged = sandbox.logLines();
    expect(logged).toContainEqual(expect.objectContaining({ event: 'file-save', thread: 1, bytes: 18 }));
    expect(JSON.stringify(logged)).not.toContain('SECRET EDIT');
    expect(JSON.stringify(logged)).not.toContain('crlf.txt');
  });

  test('replaces the file whole, so the old bytes are never cut, and leaves no temp file', async () => {
    const { worktree } = await setUp();
    // A second name of the old file: a write in place would change it too.
    const before = join(sandbox.repos, 'readme-before.md');
    linkSync(join(worktree, 'readme.md'), before);
    const version = await versionOf('/threads/1', 'readme.md');

    expect((await server('/threads/1/file', { path: 'readme.md', text: 'new text\n', version })).status).toBe(200);
    expect(readFileSync(join(worktree, 'readme.md'), 'utf8')).toBe('new text\n');
    expect(readFileSync(before, 'utf8')).toBe('one\ntwo\nthree\n');
    expect(readdirSync(worktree).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('refuses when the file changed on disk after it was read, and keeps the new text', async () => {
    const { worktree } = await setUp();
    const version = await versionOf('/threads/1', 'readme.md');
    writeFileSync(join(worktree, 'readme.md'), 'the Agent wrote this\n');

    const saved = await server('/threads/1/file', { path: 'readme.md', text: 'mine\n', version });
    expect(saved.status).toBe(409);
    expect(readFileSync(join(worktree, 'readme.md'), 'utf8')).toBe('the Agent wrote this\n');
  });

  test('is refused in the Main checkout, which stays as it was', async () => {
    const { main } = await setUp();
    const version = await versionOf('/projects/1', 'readme.md');

    const saved = await server('/projects/1/file', { path: 'readme.md', text: 'changed\n', version });
    expect(saved.status).toBe(403);
    expect(saved.body).toEqual({ error: 'The Main checkout is read-only: Primum never changes it. Edit the file in a Thread worktree.' });
    expect(readFileSync(join(main, 'readme.md'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(sandbox.git(main, ['status', '--porcelain'])).toBe('');
  });

  test('refuses a text over 1 MB and a body that is not a save', async () => {
    await setUp();
    const version = await versionOf('/threads/1', 'readme.md');
    expect((await server('/threads/1/file', { path: 'readme.md', text: 'x'.repeat(1024 * 1024 + 1), version })).status).toBe(413);
    expect((await server('/threads/1/file', { path: 'readme.md' })).status).toBe(400);
  });
});

describe('the diff of a Thread', () => {
  test('shows its commits, its uncommitted changes and its new files against the Base branch, and not newer base commits', async () => {
    const { worktree } = await setUp();
    writeFileSync(join(worktree, 'readme.md'), 'one\nTWO\nthree\n');
    sandbox.git(worktree, ['commit', '-q', '-am', 'change two']);
    writeFileSync(join(worktree, 'src', 'app.ts'), 'export const app = 2;\n');
    sandbox.git(worktree, ['mv', 'readme.md', 'notes.md']);
    writeFileSync(join(worktree, 'new.txt'), 'brand new\nfile\n');
    writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 2]));
    // A later commit on the Base branch, fetched: the diff starts where the Thread left the base.
    const other = sandbox.clone('other');
    writeFileSync(join(other, 'base-only.txt'), 'later on main\n');
    sandbox.git(other, ['add', '-A']);
    sandbox.git(other, ['commit', '-q', '-m', 'later']);
    sandbox.git(other, ['push', '-q', 'origin', 'main']);
    sandbox.git(worktree, ['fetch', '-q', 'origin']);

    const got = await server('/threads/1/diff');
    expect(got.status).toBe(200);
    const diff = parseThreadDiff(got.body);
    expect(diff?.base).toBe('main');
    const byPath = new Map((diff?.files ?? []).map((file) => [file.path, file]));
    expect([...byPath.keys()]).toEqual(['blob.bin', 'new.txt', 'notes.md', 'src/app.ts']);

    const lines = (file: DiffFile | undefined) => file?.hunks.flatMap((hunk) => hunk.lines) ?? [];
    expect(byPath.get('notes.md')).toMatchObject({ status: 'renamed', oldPath: 'readme.md' });
    expect(lines(byPath.get('notes.md'))).toEqual(
      expect.arrayContaining([
        { kind: 'removed', text: 'two' },
        { kind: 'added', text: 'TWO' },
      ]),
    );
    expect(lines(byPath.get('src/app.ts'))).toEqual(
      expect.arrayContaining([
        { kind: 'removed', text: 'export const app = 1;' },
        { kind: 'added', text: 'export const app = 2;' },
      ]),
    );
    expect(byPath.get('new.txt')).toMatchObject({ status: 'added', note: null });
    expect(lines(byPath.get('new.txt'))).toEqual([
      { kind: 'added', text: 'brand new' },
      { kind: 'added', text: 'file' },
    ]);
    expect(byPath.get('blob.bin')).toMatchObject({ status: 'added', hunks: [], note: 'A binary file.' });
  });

  test('of a deleted file and of a Thread with no changes', async () => {
    const { worktree } = await setUp();
    const clean = parseThreadDiff((await server('/threads/1/diff')).body);
    expect(clean?.files).toEqual([]);

    sandbox.git(worktree, ['rm', '-q', 'src/app.ts']);
    const diff = parseThreadDiff((await server('/threads/1/diff')).body);
    expect(diff?.files).toEqual([
      {
        path: 'src/app.ts',
        oldPath: null,
        status: 'deleted',
        hunks: [{ header: '@@ -1 +0,0 @@', lines: [{ kind: 'removed', text: 'export const app = 1;' }] }],
        note: null,
      },
    ]);
  });

  test('of an untracked build folder lists 2,000 files and reads none after the line budget', async () => {
    const { worktree } = await setUp();
    writeFileSync(join(worktree, 'a-big.txt'), 'line\n'.repeat(20_001));
    mkdirSync(join(worktree, 'build'));
    for (let index = 0; index < 2_001; index++) writeFileSync(join(worktree, 'build', `${String(index).padStart(4, '0')}.txt`), 'built\n');

    const diff = parseThreadDiff((await server('/threads/1/diff')).body);
    expect(diff?.files).toHaveLength(2_000);
    expect(diff?.files[0]).toMatchObject({ path: 'a-big.txt', hunks: [], note: 'Too large to show here.' });
    expect(diff?.files[1]).toMatchObject({ path: 'build/0000.txt', hunks: [], note: 'Too large to show here.' });
  });
});

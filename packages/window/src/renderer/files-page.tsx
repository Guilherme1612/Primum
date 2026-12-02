import { useEffect, useEffectEvent, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { EditorView } from '@codemirror/view';
import type { FileContent, FileList, FolderRef, ThreadDiff } from '@primum/server/files-view';
import type { SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import { DiffView } from './diff-view.tsx';
import { Editor } from './editor.tsx';
import { Icon } from './icons.tsx';
import { Modal } from './modal.tsx';
import { isMac } from './needs-me.tsx';

// The Files page: the files of a Thread worktree, or of a Main checkout (read-only), one
// file open at a time, and the diff of a Thread's changes.

type Folder = FolderRef & { label: string };
type OpenFile = { path: string; content: FileContent; load: number };
type Leaving = { go(): void };

const folderKey = (where: FolderRef) => `${where.kind}:${where.id}`;
const shortcut = (key: string) => (isMac ? `⌘${key}` : `Ctrl+${key}`);
const readOnlyNote = 'The Main checkout is read-only: Primum never changes it. Edit the file in a Thread worktree.';
const matchesMost = 50;

export function FilesPage(props: { projects: SnapshotProject[]; threads: SnapshotThread[]; openThreadId: number | null; shown: boolean }) {
  const startIn = props.threads.find((thread) => thread.id === props.openThreadId && thread.state !== 'archived');
  // The first folder is the open Thread's; after that the page keeps the folder the user picked.
  const [chosen, setChosen] = useState(startIn ? folderKey({ kind: 'thread', id: startIn.id }) : null);
  const projectName = (id: number) => props.projects.find((project) => project.id === id)?.name ?? '';
  const folders: Folder[] = [
    ...props.threads
      .filter((thread) => thread.state !== 'archived')
      .map((thread): Folder => ({ kind: 'thread', id: thread.id, label: `${projectName(thread.projectId)} · ${thread.title}` })),
    ...props.projects.map((project): Folder => ({ kind: 'project', id: project.id, label: `${project.name} · Main checkout (read-only)` })),
  ];
  const folder = folders.find((one) => folderKey(one) === chosen) ?? folders[0];
  if (!folder) {
    return (
      <div className="empty" hidden={!props.shown}>
        <h2>No projects yet</h2>
        <p>Add a folder that you cloned from a repo, then its files show here.</p>
      </div>
    );
  }
  return <FolderFiles key={folderKey(folder)} folders={folders} folder={folder} onPick={setChosen} shown={props.shown} />;
}

function FolderFiles(props: { folders: Folder[]; folder: Folder; onPick(key: string): void; shown: boolean }) {
  const { kind, id } = props.folder;
  const where: FolderRef = { kind, id };
  const [list, setList] = useState<FileList | { problem: string } | null>(null);
  const [listLoads, setListLoads] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [file, setFile] = useState<OpenFile | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [diff, setDiff] = useState<ThreadDiff | { problem: string } | null>(null);
  const [finding, setFinding] = useState(false);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const view = useRef<EditorView | null>(null);
  const loads = useRef(0);

  useEffect(() => {
    let live = true;
    void window.primum.files({ kind, id }).then((got) => {
      if (live) setList(got);
    });
    return () => {
      live = false;
    };
  }, [kind, id, listLoads]);

  const files = list && !('problem' in list) ? list : null;
  const editable = files?.editable === true;
  const tree = useMemo(() => treeOf(files?.files ?? []), [files]);

  // Runs `go` now, or after the user saves or drops the unsaved changes.
  function guarded(go: () => void) {
    if (dirty) setLeaving({ go });
    else go();
  }

  async function openFile(path: string) {
    const got = await window.primum.readFile(where, path);
    if ('problem' in got) {
      setNote({ text: got.problem, problem: true });
      return;
    }
    loads.current += 1;
    setFile({ path: got.path, content: got.content, load: loads.current });
    setVersion(got.content.kind === 'text' ? got.content.version : null);
    setDirty(false);
    setNote(null);
    setShowDiff(false);
    setExpanded((current) => new Set([...current, ...parentsOf(got.path)]));
  }

  async function save(): Promise<boolean> {
    const editor = view.current;
    if (!file || file.content.kind !== 'text' || !editor || version === null) return false;
    if (!editable) {
      setNote({ text: readOnlyNote, problem: true });
      return false;
    }
    const text = editor.state.sliceDoc();
    setSaving(true);
    const got = await window.primum.saveFile(where, file.path, text, version);
    setSaving(false);
    if ('problem' in got) {
      setNote({ text: got.problem, problem: true });
      return false;
    }
    setVersion(got.version);
    setDirty(editor.state.sliceDoc() !== text);
    setNote({ text: `Saved ${got.path}.`, problem: false });
    return true;
  }

  async function loadDiff() {
    setDiff(null);
    setDiff(await window.primum.diff(id));
  }

  function refresh() {
    setListLoads((count) => count + 1);
    if (showDiff) void loadDiff();
  }

  // The capture phase comes first, so the editor and the browser do not take the keys.
  const onShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return;
    if (event.code !== 'KeyS' && event.code !== 'KeyP') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.code === 'KeyS') void save();
    else setFinding(true);
  });
  const { shown } = props;
  useEffect(() => {
    if (!shown) return;
    const listener = (event: globalThis.KeyboardEvent) => onShortcut(event);
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [shown]);

  return (
    <div className="files-page" hidden={!props.shown}>
      <header className="git-head files-head">
        <select
          className="files-folder"
          aria-label="Folder"
          value={folderKey(props.folder)}
          onChange={(event) => {
            const next = event.target.value;
            guarded(() => props.onPick(next));
          }}
        >
          {props.folders.map((one) => (
            <option key={folderKey(one)} value={folderKey(one)}>
              {one.label}
            </option>
          ))}
        </select>
        <span className="grow" />
        {kind === 'thread' && (
          <div className="seg" role="group" aria-label="Show">
            <button className={showDiff ? '' : 'on'} aria-pressed={!showDiff} onClick={() => setShowDiff(false)}>
              File
            </button>
            <button
              className={showDiff ? 'on' : ''}
              aria-pressed={showDiff}
              onClick={() => {
                setShowDiff(true);
                void loadDiff();
              }}
            >
              Diff
            </button>
          </div>
        )}
        <button className="btn sm" title={shortcut('P')} disabled={!files} onClick={() => setFinding(true)}>
          Open file…
        </button>
        <button className="btn sm" onClick={refresh}>
          Refresh
        </button>
      </header>
      {files && !editable && (
        <div className="banner" role="status">
          <Icon name="warn" size={13} /> Read-only: this is the Main checkout. Primum never changes it; edit files in a Thread worktree.
        </div>
      )}
      <div className="files-body">
        <nav className="files-tree" aria-label="Files">
          {list === null && <div className="empty-row">Reading the files…</div>}
          {list && 'problem' in list && (
            <p className="refusal files-note" role="alert">
              {list.problem}
            </p>
          )}
          {files && files.files.length === 0 && <div className="empty-row">No files.</div>}
          {files && (
            <TreeDir
              dir={tree}
              prefix=""
              depth={0}
              expanded={expanded}
              openPath={file?.path ?? null}
              onToggle={(path) =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (!next.delete(path)) next.add(path);
                  return next;
                })
              }
              onOpen={(path) => guarded(() => void openFile(path))}
            />
          )}
          {files && files.more > 0 && <div className="empty-row">{files.more} more files are not listed.</div>}
        </nav>
        <section className="files-main">
          <div className="files-file" hidden={showDiff}>
            {file && (
              <div className="files-bar">
                <span className="mono files-path" title={file.path}>
                  {file.path}
                </span>
                {dirty && <span className="chip">Unsaved</span>}
                <span className="grow" />
                {note && (
                  <span className={note.problem ? 'refusal' : 'faint small'} role={note.problem ? 'alert' : 'status'}>
                    {note.text}
                  </span>
                )}
                {editable && file.content.kind === 'text' && (
                  <button className="btn sm" title={shortcut('S')} disabled={!dirty || saving} onClick={() => void save()}>
                    {saving ? <span className="spin" /> : null} Save
                  </button>
                )}
              </div>
            )}
            {!file && note && (
              <p className="refusal files-note" role="alert">
                {note.text}
              </p>
            )}
            {!file && (
              <div className="empty">
                <p>Pick a file in the tree, or press {shortcut('P')} to open one by name.</p>
              </div>
            )}
            {file?.content.kind === 'text' && (
              <Editor key={file.load} text={file.content.text} path={file.path} readOnly={!editable} view={view} onDirty={setDirty} />
            )}
            {file?.content.kind === 'binary' && <div className="empty">A binary file: the Files page shows only text.</div>}
            {file?.content.kind === 'too-large' && (
              <div className="empty">This file is {Math.ceil(file.content.bytes / 1024)} KB: the Files page opens a file of 1 MB at most.</div>
            )}
          </div>
          {showDiff && <DiffView diff={diff} />}
        </section>
      </div>
      {finding && files && (
        <QuickOpen
          files={files.files}
          onClose={() => setFinding(false)}
          onPick={(path) => {
            setFinding(false);
            guarded(() => void openFile(path));
          }}
        />
      )}
      {leaving && file && (
        <LeaveDialog
          path={file.path}
          busy={saving}
          onCancel={() => setLeaving(null)}
          onDiscard={() => {
            setLeaving(null);
            setDirty(false);
            leaving.go();
          }}
          onSave={async () => {
            const saved = await save();
            setLeaving(null);
            if (saved) leaving.go();
          }}
        />
      )}
    </div>
  );
}

type Dir = { dirs: Map<string, Dir>; files: string[] };

// The list is sorted, so each folder and each file comes in name order.
function treeOf(paths: string[]): Dir {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const path of paths) {
    const parts = path.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let child = dir.dirs.get(part);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        dir.dirs.set(part, child);
      }
      dir = child;
    }
    dir.files.push(path);
  }
  return root;
}

function parentsOf(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

function TreeDir(props: {
  dir: Dir;
  prefix: string;
  depth: number;
  expanded: ReadonlySet<string>;
  openPath: string | null;
  onToggle(path: string): void;
  onOpen(path: string): void;
}) {
  const indent = { paddingLeft: 8 + props.depth * 12 };
  return (
    <>
      {[...props.dir.dirs].map(([name, child]) => {
        const path = `${props.prefix}${name}`;
        const open = props.expanded.has(path);
        return (
          <div key={path}>
            <button className="tree-row" style={indent} aria-expanded={open} onClick={() => props.onToggle(path)}>
              <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} /> {name}
            </button>
            {open && <TreeDir {...props} dir={child} prefix={`${path}/`} depth={props.depth + 1} />}
          </div>
        );
      })}
      {props.dir.files.map((path) => (
        <button
          key={path}
          className={path === props.openPath ? 'tree-row file on' : 'tree-row file'}
          style={indent}
          title={path}
          aria-current={path === props.openPath ? 'true' : undefined}
          onClick={() => props.onOpen(path)}
        >
          <Icon name="file" size={12} /> {path.slice(path.lastIndexOf('/') + 1)}
        </button>
      ))}
    </>
  );
}

// Matches anywhere in the path; a match in the file name ranks first, then shorter paths.
function ranked(files: string[], query: string): string[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === '') return files.slice(0, matchesMost);
  const scored: { path: string; score: number }[] = [];
  for (const path of files) {
    const lower = path.toLowerCase();
    if (!lower.includes(wanted)) continue;
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    scored.push({ path, score: name.startsWith(wanted) ? 0 : name.includes(wanted) ? 1 : 2 });
  }
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  return scored.slice(0, matchesMost).map((match) => match.path);
}

function QuickOpen(props: { files: string[]; onPick(path: string): void; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const matches = useMemo(() => ranked(props.files, query), [props.files, query]);
  const at = Math.min(active, matches.length - 1);

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive(Math.max(0, Math.min(matches.length - 1, at + step)));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const picked = matches[at];
      if (picked !== undefined) props.onPick(picked);
    }
  }

  return (
    <Modal label="Open a file" size="quick" onClose={props.onClose}>
      <input
        className="quick-input"
        aria-label="File name"
        placeholder="Type a file name"
        autoFocus
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <ul className="quick-list" role="listbox" aria-label="Matching files">
        {matches.length === 0 && <li className="empty-row">No file matches.</li>}
        {matches.map((path, index) => {
          const cut = path.lastIndexOf('/') + 1;
          return (
            <li
              key={path}
              role="option"
              aria-selected={index === at}
              className={index === at ? 'quick-row on' : 'quick-row'}
              onMouseEnter={() => setActive(index)}
              onClick={() => props.onPick(path)}
            >
              <span>{path.slice(cut)}</span>
              {cut > 0 && <small className="faint">{path.slice(0, cut - 1)}</small>}
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

function LeaveDialog(props: { path: string; busy: boolean; onSave(): void; onDiscard(): void; onCancel(): void }) {
  return (
    <Modal
      label="Unsaved changes"
      onClose={props.onCancel}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button className="btn" onClick={props.onDiscard}>
            Discard changes
          </button>
          <button className="btn primary" autoFocus disabled={props.busy} onClick={props.onSave}>
            Save
          </button>
        </>
      }
    >
      <p>
        <span className="mono">{props.path}</span> has changes that are not saved.
      </p>
    </Modal>
  );
}

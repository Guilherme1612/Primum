import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Confirm } from '@primum/server/git-rules';
import { projectIcons } from '@primum/server/project-icon';
import type { Snapshot, SnapshotAgent, SnapshotProject } from '@primum/server/snapshot';
import type { CliReply } from '../api.ts';
import { ArchivedPane } from './archive.tsx';
import { DiagnosticsDialog } from './diagnostics-dialog.tsx';
import { FilesPage } from './files-page.tsx';
import { GitPage } from './git-page.tsx';
import { Icon, ProjectGlyph, ProjectMark, projectColor } from './icons.tsx';
import { closeOnEscape } from './keys.ts';
import { Modal } from './modal.tsx';
import { isMac, longestWaiting, NeedsMeCount } from './needs-me.tsx';
import { CommandPalette, paletteShortcut, usePaletteKey, type PaletteAction } from './palette.tsx';
import { RenameDialog } from './rename-dialog.tsx';
import { Sidebar } from './sidebar.tsx';
import { confirmed, StepDialog } from './step-dialog.tsx';
import { ThreadMenu, type ThreadMenuAt } from './thread-menu.tsx';
import { ThreadPane } from './thread-pane.tsx';
import { ToolCheckPage } from './tool-check.tsx';
import { UpdateCard } from './update-card.tsx';

type Menu = { project: SnapshotProject; left: number; top: number };
type Asking = { argv: string[]; confirm: Confirm };
type Page = 'git' | 'files' | 'tools';
type Renaming = { kind: 'project'; name: string } | { kind: 'thread'; id: number; title: string };

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [threadMenu, setThreadMenu] = useState<ThreadMenuAt | null>(null);
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const [adding, setAdding] = useState(false);
  const [openThreadId, setOpenThreadId] = useState<number | null>(null);
  const [newThreadIn, setNewThreadIn] = useState<SnapshotProject | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  // The Files page stays mounted once it opened, so unsaved text survives a page switch.
  const [filesKept, setFilesKept] = useState(false);
  const [removing, setRemoving] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const [palette, setPalette] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);

  // The server marks only the first snapshot of the first launch, which opens the Tool check.
  useEffect(
    () =>
      window.primum.onSnapshot((next) => {
        setSnapshot(next);
        if (next.firstLaunch) setPage('tools');
      }),
    [],
  );
  // The sidebar shows from the first snapshot on; the window logs its start-up time once.
  const hasSnapshot = snapshot !== null;
  useEffect(() => {
    if (hasSnapshot) window.primum.shown();
  }, [hasSnapshot]);
  useEffect(
    () =>
      window.primum.onOpenThread((id) => {
        setPage(null);
        setOpenThreadId(id);
      }),
    [],
  );
  usePaletteKey(useCallback(() => setPalette(true), []));

  // The capture phase comes before the terminal, which would type the key into the Agent.
  const first = longestWaiting(snapshot);
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent) => {
      if (!(isMac ? event.metaKey : event.ctrlKey) || event.code !== 'KeyJ' || event.shiftKey || event.altKey) return;
      if (first === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      setPage(null);
      setOpenThreadId(first);
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [first]);

  async function run(argv: string[]): Promise<CliReply> {
    const reply = await window.primum.run(argv);
    const failed = reply.exitCode !== 0 && !reply.confirm;
    setProblem(failed ? reply.stderr.trim() || `primum ${argv.slice(0, 2).join(' ')} failed.` : null);
    return reply;
  }

  function openThreadPane(id: number) {
    setPage(null);
    setOpenThreadId(id);
  }

  function openPage(next: Page | null) {
    if (next === 'files') setFilesKept(true);
    setPage(next);
  }

  async function addProject() {
    const folder = await window.primum.pickFolder();
    if (folder === null) return;
    setAdding(true);
    try {
      await run(['project', 'add', folder]);
    } finally {
      setAdding(false);
    }
  }

  async function removeProject(argv: string[]) {
    setBusy(true);
    const reply = await run(argv);
    setBusy(false);
    setRemoving(reply.confirm ? { argv, confirm: reply.confirm } : null);
  }

  async function openLogsFolder() {
    setProblem(await window.primum.openLogsFolder());
  }

  async function stopAllAndQuit() {
    const reply = await window.primum.stopAllAndQuit();
    if (reply.exitCode !== 0) setProblem(reply.stderr.trim() || 'Primum could not stop the Agents.');
  }

  const projects = snapshot?.projects ?? [];
  const threads = snapshot?.threads ?? [];
  const openThread = threads.find((thread) => thread.id === openThreadId);
  const openProject = projects.find((project) => project.id === openThread?.projectId);
  const newThreadProject = openProject ?? projects[0];
  const actions: PaletteAction[] = [
    { label: 'Git page', hint: 'Branches, commits and pull requests of a Project', act: () => openPage('git') },
    { label: 'Files page', hint: 'Browse and edit the files of a Thread worktree', act: () => openPage('files') },
    { label: 'Tool check', hint: 'The tools Primum needs, and how to fix one that is not ready', act: () => openPage('tools') },
    { label: 'Add project…', hint: 'Pick a folder that is a clone', act: () => void addProject() },
    ...(newThreadProject ? [{ label: 'New thread…', hint: `Start a Thread in ${newThreadProject.name}`, act: () => setNewThreadIn(newThreadProject) }] : []),
    { label: 'Save diagnostics…', hint: 'A zip of the logs and versions in Downloads; Primum sends nothing', act: () => setDiagnostics(true) },
    { label: 'Open logs folder', hint: 'The log files in the file manager', act: () => void openLogsFolder() },
    { label: 'Stop all agents and quit', hint: 'Stop every Agent, then close Primum', act: () => void stopAllAndQuit() },
  ];

  return (
    <div id="app">
      <ProjectBar
        projects={projects}
        openId={menu?.project.id ?? null}
        adding={adding}
        onAdd={addProject}
        onStopAll={stopAllAndQuit}
        onOpen={(project, button) => {
          const box = button.getBoundingClientRect();
          setMenu({ project, left: box.right + 6, top: box.top });
        }}
      />
      <header id="top" aria-label="Top bar">
        <button className={page === 'git' ? 'topbtn on' : 'topbtn'} aria-pressed={page === 'git'} title="The Git page" onClick={() => openPage(page === 'git' ? null : 'git')}>
          <Icon name="branch" size={13} /> Git
        </button>
        <button className={page === 'files' ? 'topbtn on' : 'topbtn'} aria-pressed={page === 'files'} title="The Files page" onClick={() => openPage(page === 'files' ? null : 'files')}>
          <Icon name="file" size={13} /> Files
        </button>
        <span className="grow" />
        <button className="topbtn" aria-label="Command palette" title={`Command palette (${paletteShortcut})`} onClick={() => setPalette(true)}>
          Commands <kbd>{paletteShortcut}</kbd>
        </button>
        <NeedsMeCount snapshot={snapshot} onOpen={openThreadPane} />
      </header>
      <Sidebar
        projects={projects}
        threads={threads}
        openThreadId={openThreadId}
        onOpenThread={openThreadPane}
        onNewThread={setNewThreadIn}
        onThreadMenu={(thread, left, top) => setThreadMenu({ thread, left, top })}
      />
      <main id="main">
        {filesKept && <FilesPage projects={projects} threads={threads} openThreadId={openThreadId} shown={page === 'files'} />}
        {page === 'files' ? null : page === 'git' ? (
          <GitPage projects={projects} threads={threads} run={run} />
        ) : page === 'tools' ? (
          <ToolCheckPage run={run} />
        ) : openThread?.state === 'archived' ? (
          <ArchivedPane key={openThread.id} thread={openThread} agent={snapshot?.agents.find((agent) => agent.id === openThread.agent)} />
        ) : openThread ? (
          <ThreadPane
            key={openThread.id}
            thread={openThread}
            agent={snapshot?.agents.find((agent) => agent.id === openThread.agent)}
            promptBox={snapshot?.promptBox ?? 'dock'}
            waits={snapshot?.waits.filter((wait) => wait.threadId === openThread.id) ?? []}
            run={run}
            onMenu={(button) => {
              const box = button.getBoundingClientRect();
              setThreadMenu({ thread: openThread, left: box.right - 248, top: box.bottom + 4 });
            }}
          />
        ) : (
          <MainEmpty snapshot={snapshot} adding={adding} onAdd={addProject} />
        )}
      </main>
      {menu && (
        <ProjectMenu
          menu={menu}
          projects={projects}
          onClose={() => setMenu(null)}
          onRun={(argv) => {
            setMenu(null);
            void run(argv);
          }}
          onRename={() => {
            setMenu(null);
            setRenaming({ kind: 'project', name: menu.project.name });
          }}
          onRemove={() => {
            setMenu(null);
            void removeProject(['project', 'remove', menu.project.name]);
          }}
        />
      )}
      {threadMenu && (
        <ThreadMenu
          at={threadMenu}
          onClose={() => setThreadMenu(null)}
          onRun={(argv) => {
            setThreadMenu(null);
            void run(argv);
          }}
          onRename={() => {
            setThreadMenu(null);
            setRenaming({ kind: 'thread', id: threadMenu.thread.id, title: threadMenu.thread.title });
          }}
        />
      )}
      {removing && (
        <StepDialog
          confirm={removing.confirm}
          busy={busy}
          onClose={() => setRemoving(null)}
          onConfirm={() => void removeProject(confirmed(removing.argv, removing.confirm))}
        />
      )}
      {renaming?.kind === 'project' && (
        <RenameDialog
          title="Rename project"
          field="Name"
          value={renaming.name}
          onClose={() => setRenaming(null)}
          onRename={(name) => window.primum.run(['project', 'rename', renaming.name, name])}
        />
      )}
      {renaming?.kind === 'thread' && (
        <RenameDialog
          title="Rename thread"
          field="Title"
          value={renaming.title}
          onClose={() => setRenaming(null)}
          onRename={(title) => window.primum.run(['thread', 'rename', String(renaming.id), title])}
        />
      )}
      {diagnostics && <DiagnosticsDialog onClose={() => setDiagnostics(false)} />}
      <UpdateCard offer={snapshot?.update ?? null} />
      {palette && <CommandPalette actions={actions} thread={openThread} project={openProject} onClose={() => setPalette(false)} />}
      {newThreadIn && (
        <NewThreadDialog
          project={newThreadIn}
          agents={snapshot?.agents ?? []}
          onClose={() => setNewThreadIn(null)}
          onStart={async (argv) => {
            const reply = await window.primum.run(argv);
            const started = /Started the Thread (\d+) /.exec(reply.stdout);
            if (reply.exitCode === 0) {
              setNewThreadIn(null);
              if (reply.notice) setNotice(reply.notice);
              if (started) openThreadPane(Number(started[1]));
            }
            return reply;
          }}
        />
      )}
      {notice && (
        <div className="toast notice" role="status">
          <Icon name="check" size={15} />
          <span className="grow">{notice}</span>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setNotice(null)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {problem && (
        <div className="toast error" role="alert">
          <Icon name="warn" size={15} />
          <span className="grow">{problem}</span>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setProblem(null)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function ProjectBar(props: {
  projects: SnapshotProject[];
  openId: number | null;
  adding: boolean;
  onAdd(): void;
  onStopAll(): void;
  onOpen(project: SnapshotProject, button: HTMLElement): void;
}) {
  const pinned = props.projects.filter((project) => project.pinned);
  const others = props.projects.filter((project) => !project.pinned);
  const button = (project: SnapshotProject) => (
    <button
      key={project.id}
      className="barbtn"
      aria-label={project.name}
      aria-haspopup="menu"
      aria-expanded={props.openId === project.id}
      title={project.pinned ? `${project.name} (pinned)` : project.name}
      onClick={(event) => props.onOpen(project, event.currentTarget)}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onOpen(project, event.currentTarget);
      }}
    >
      <ProjectMark id={project.id} icon={project.icon} size={28} />
    </button>
  );
  return (
    <nav id="bar" aria-label="Projects">
      <div className="bar-list">
        {pinned.map(button)}
        {pinned.length > 0 && others.length > 0 && <hr className="bar-gap" />}
        {others.map(button)}
      </div>
      <button className="barbtn add" aria-label="Add project" title="Add project" disabled={props.adding} onClick={props.onAdd}>
        {props.adding ? <span className="spin" /> : <Icon name="plus" size={18} />}
      </button>
      <button className="barbtn quit" aria-label="Stop all agents and quit" title="Stop all agents and quit" onClick={props.onStopAll}>
        <Icon name="power" size={17} />
      </button>
    </nav>
  );
}

function ProjectMenu(props: {
  menu: Menu;
  projects: SnapshotProject[];
  onClose(): void;
  onRun(argv: string[]): void;
  onRename(): void;
  onRemove(): void;
}) {
  const { project, left, top } = props.menu;
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);

  const group = props.projects.filter((other) => other.pinned === project.pinned);
  const place = group.findIndex((other) => other.id === project.id);
  const position = props.projects.findIndex((other) => other.id === project.id) + 1;

  return (
    <>
      <div className="pop-back" onClick={props.onClose} onContextMenu={props.onClose} />
      <div className="menu" role="menu" aria-label={`${project.name} actions`} style={{ left, top }}>
        <div className="mhead">
          <b>{project.name}</b>
          <small>{project.path}</small>
        </div>
        <button role="menuitem" className="mi" autoFocus onClick={props.onRename}>
          <Icon name="pencil" size={14} /> Rename…
        </button>
        <button role="menuitem" className="mi" onClick={() => props.onRun(['project', 'pin', project.name, ...(project.pinned ? ['--off'] : [])])}>
          <Icon name="pin" size={14} /> {project.pinned ? 'Unpin' : 'Pin'}
        </button>
        <button role="menuitem" className="mi" disabled={place <= 0} onClick={() => props.onRun(['project', 'move', project.name, String(position - 1)])}>
          <Icon name="arrowUp" size={14} /> Move up
        </button>
        <button
          role="menuitem"
          className="mi"
          disabled={place >= group.length - 1}
          onClick={() => props.onRun(['project', 'move', project.name, String(position + 1)])}
        >
          <Icon name="arrowDown" size={14} /> Move down
        </button>
        <button role="menuitem" className="mi" onClick={props.onRemove}>
          <Icon name="trash" size={14} /> Remove project…
        </button>
        <div className="msep" />
        <div className="mhead">Icon</div>
        <div className="glyphs" role="group" aria-label="Icon" style={projectColor(project.id)}>
          {projectIcons.map((icon) => (
            <button
              key={icon}
              role="menuitemradio"
              aria-checked={project.icon === icon}
              aria-label={icon}
              title={icon}
              className={project.icon === icon ? 'glyph on' : 'glyph'}
              onClick={() => props.onRun(['project', 'icon', project.name, icon])}
            >
              <ProjectGlyph icon={icon} size={17} />
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

function NewThreadDialog(props: {
  project: SnapshotProject;
  agents: SnapshotAgent[];
  onClose(): void;
  onStart(argv: string[]): Promise<CliReply>;
}) {
  const [title, setTitle] = useState('');
  const [agent, setAgent] = useState(props.agents.find((one) => one.tooOld === null)?.id ?? '');
  const tooOld = props.agents.filter((one) => one.tooOld !== null);
  const [base, setBase] = useState(props.project.defaultBranch ?? '');
  const [branch, setBranch] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const argv = ['thread', 'new', props.project.name, '--agent', agent, '--title', title.trim()];
    if (base.trim() !== '') argv.push('--base', base.trim());
    if (branch.trim() !== '') argv.push('--branch', branch.trim());
    const reply = await props.onStart(argv);
    setBusy(false);
    if (reply.exitCode !== 0) setRefusal(reply.stderr.trim());
  }

  return (
    <Modal
      label="New thread"
      title={`New thread in ${props.project.name}`}
      onClose={props.onClose}
      onSubmit={submit}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || title.trim() === '' || agent === ''}>
            {busy ? <span className="spin" /> : null} Start
          </button>
        </>
      }
    >
      <label className="field">
        <span>Title</span>
        <input value={title} autoFocus placeholder="What should the Agent do?" onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="field">
        <span>Agent</span>
        <select value={agent} onChange={(event) => setAgent(event.target.value)}>
          {props.agents.map((option) => (
            <option key={option.id} value={option.id} disabled={option.tooOld !== null}>
              {option.tooOld === null ? option.displayName : `${option.displayName} (too old)`}
            </option>
          ))}
        </select>
      </label>
      {tooOld.map((one) => (
        <p key={one.id} className="faint">
          {one.tooOld}
        </p>
      ))}
      <label className="field">
        <span>Base branch</span>
        <input value={base} onChange={(event) => setBase(event.target.value)} />
      </label>
      <label className="field">
        <span>Branch</span>
        <input value={branch} placeholder="Named after the title, or an existing branch" onChange={(event) => setBranch(event.target.value)} />
      </label>
      {refusal && (
        <p className="refusal" role="alert">
          {refusal}
        </p>
      )}
    </Modal>
  );
}

function MainEmpty(props: { snapshot: Snapshot | null; adding: boolean; onAdd(): void }) {
  if (props.snapshot === null) {
    return (
      <div className="empty">
        <span className="spin" />
        <p>Connecting to Primum…</p>
      </div>
    );
  }
  if (props.snapshot.projects.length === 0) {
    return (
      <div className="empty">
        <h2>No projects yet</h2>
        <p>Add a folder that you cloned from a repo.</p>
        <button className="btn primary" disabled={props.adding} onClick={props.onAdd}>
          <Icon name="folderPlus" size={15} /> Add a folder
        </button>
      </div>
    );
  }
  return (
    <div className="empty">
      <h2>No thread open</h2>
      <p>Pick a thread in the sidebar, or start one with the + next to a project.</p>
    </div>
  );
}

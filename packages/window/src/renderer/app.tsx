import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Confirm } from '@primum/server/git-rules';
import { projectIcons } from '@primum/server/project-icon';
import type { Snapshot, SnapshotAgent, SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import type { CliReply } from '../api.ts';
import { ArchiveDialog, ArchivedPane } from './archive.tsx';
import { GitPage } from './git-page.tsx';
import { Icon, ProjectGlyph, ProjectMark, projectColor } from './icons.tsx';
import { closeOnEscape } from './keys.ts';
import { ChatView, PromptBox, useChatTurns } from './chat-view.tsx';
import { isMac, longestWaiting, NeedsMeCards, NeedsMeCount, type Wait } from './needs-me.tsx';
import { confirmed, StepDialog } from './step-dialog.tsx';
import { TerminalView } from './terminal-view.tsx';

type Menu = { project: SnapshotProject; left: number; top: number };
type Asking = { argv: string[]; confirm: Confirm };

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [renaming, setRenaming] = useState<SnapshotProject | null>(null);
  const [adding, setAdding] = useState(false);
  const [openThreadId, setOpenThreadId] = useState<number | null>(null);
  const [newThreadIn, setNewThreadIn] = useState<SnapshotProject | null>(null);
  const [gitOpen, setGitOpen] = useState(false);
  const [removing, setRemoving] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => window.primum.onSnapshot(setSnapshot), []);
  useEffect(
    () =>
      window.primum.onOpenThread((id) => {
        setGitOpen(false);
        setOpenThreadId(id);
      }),
    [],
  );

  // The capture phase comes before the terminal, which would type the key into the Agent.
  const first = longestWaiting(snapshot);
  useEffect(() => {
    const listener = (event: globalThis.KeyboardEvent) => {
      if (!(isMac ? event.metaKey : event.ctrlKey) || event.code !== 'KeyJ' || event.shiftKey || event.altKey) return;
      if (first === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      setGitOpen(false);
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
    setGitOpen(false);
    setOpenThreadId(id);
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

  async function stopAllAndQuit() {
    const reply = await window.primum.stopAllAndQuit();
    if (reply.exitCode !== 0) setProblem(reply.stderr.trim() || 'Primum could not stop the Agents.');
  }

  const projects = snapshot?.projects ?? [];
  const threads = snapshot?.threads ?? [];
  const openThread = threads.find((thread) => thread.id === openThreadId);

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
        <button className={gitOpen ? 'topbtn on' : 'topbtn'} aria-pressed={gitOpen} title="The Git page" onClick={() => setGitOpen((open) => !open)}>
          <Icon name="branch" size={13} /> Git
        </button>
        <span className="grow" />
        <NeedsMeCount snapshot={snapshot} onOpen={openThreadPane} />
      </header>
      <Sidebar
        projects={projects}
        threads={threads}
        openThreadId={openThreadId}
        onOpenThread={openThreadPane}
        onNewThread={setNewThreadIn}
      />
      <main id="main">
        {gitOpen ? (
          <GitPage projects={projects} threads={threads} run={run} />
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
            setRenaming(menu.project);
          }}
          onRemove={() => {
            setMenu(null);
            void removeProject(['project', 'remove', menu.project.name]);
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
      {renaming && (
        <RenameDialog
          project={renaming}
          onClose={() => setRenaming(null)}
          onRename={(name) => window.primum.run(['project', 'rename', renaming.name, name])}
        />
      )}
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
              if (started) setOpenThreadId(Number(started[1]));
            }
            return reply;
          }}
        />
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

function RenameDialog(props: { project: SnapshotProject; onClose(): void; onRename(name: string): Promise<CliReply> }) {
  const [name, setName] = useState(props.project.name);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const reply = await props.onRename(name);
    setBusy(false);
    if (reply.exitCode === 0) props.onClose();
    else setRefusal(reply.stderr.trim());
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <form className="modal" role="dialog" aria-label="Rename project" onSubmit={submit}>
        <div className="modal-head">
          <h2>Rename project</h2>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Name</span>
            <input value={name} autoFocus onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} />
          </label>
          {refusal && (
            <p className="refusal" role="alert">
              {refusal}
            </p>
          )}
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || name.trim() === ''}>
            Rename
          </button>
        </div>
      </form>
    </div>
  );
}

function Sidebar(props: {
  projects: SnapshotProject[];
  threads: SnapshotThread[];
  openThreadId: number | null;
  onOpenThread(id: number): void;
  onNewThread(project: SnapshotProject): void;
}) {
  const { projects } = props;
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const toggle = (projectId: number) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });
  const row = (thread: SnapshotThread) => (
    <button
      key={thread.id}
      className={`thread${thread.state === 'archived' ? ' archived' : ''}${thread.id === props.openThreadId ? ' on' : ''}`}
      aria-current={thread.id === props.openThreadId ? 'page' : undefined}
      onClick={() => props.onOpenThread(thread.id)}
    >
      <StatusMark status={thread.status} />
      <span className="thread-title">{thread.title}</span>
      <small className="thread-branch">{thread.branch}</small>
    </button>
  );
  return (
    <aside id="side" aria-label="Threads">
      <section className="sec" aria-label="Pinned">
        <div className="sec-head plain">
          <Icon name="pin" size={12} />
          <h3 className="sec-label">Pinned</h3>
        </div>
        <div className="empty-row">No pinned threads.</div>
      </section>
      {projects.map((project) => {
        const threads = props.threads.filter((thread) => thread.projectId === project.id);
        const live = threads.filter((thread) => thread.state !== 'archived');
        const archived = threads.filter((thread) => thread.state === 'archived');
        const open = expanded.has(project.id) || archived.some((thread) => thread.id === props.openThreadId);
        return (
          <section className="sec" key={project.id} aria-label={project.name}>
            <div className="sec-head">
              <ProjectMark id={project.id} icon={project.icon} size={20} />
              <h3 className="sec-name">{project.name}</h3>
              {project.pinned && (
                <span className="pinmark" title="Pinned" aria-label="Pinned">
                  <Icon name="pin" size={12} />
                </span>
              )}
              <span className="count">{live.length}</span>
              <button className="iconbtn" aria-label={`New thread in ${project.name}`} title="New thread" onClick={() => props.onNewThread(project)}>
                <Icon name="plus" size={14} />
              </button>
            </div>
            {live.length === 0 && <div className="empty-row">{archived.length === 0 ? 'No threads yet.' : 'No live threads.'}</div>}
            {live.map(row)}
            {archived.length > 0 && (
              <>
                <button className="archived-toggle" aria-expanded={open} onClick={() => toggle(project.id)}>
                  <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} /> Archived ({archived.length})
                </button>
                {open && archived.map(row)}
              </>
            )}
          </section>
        );
      })}
    </aside>
  );
}

function StatusMark({ status }: { status: SnapshotThread['status'] }) {
  switch (status) {
    case 'working':
      return <span className="mark spin" role="img" aria-label="Working" title="Working" />;
    case 'finished':
      return (
        <span className="mark st green" role="img" aria-label="Finished" title="Finished">
          <Icon name="check" size={13} />
        </span>
      );
    case 'needs-me':
      return (
        <span className="mark st red" role="img" aria-label="Needs me" title="Needs me">
          <Icon name="warn" size={13} />
        </span>
      );
    default:
      return null;
  }
}

function ThreadPane(props: {
  thread: SnapshotThread;
  agent: SnapshotAgent | undefined;
  promptBox: Snapshot['promptBox'];
  waits: Wait[];
  run(argv: string[]): Promise<CliReply>;
}) {
  const { thread } = props;
  const id = String(thread.id);
  const chat = props.agent?.chat === true && thread.readerDrift === null;
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const shown = chat ? view : 'terminal';
  const turns = useChatTurns(thread.id, thread.chatVersion, chat);
  const [archiving, setArchiving] = useState<Confirm | null>(null);
  const { run } = props;

  const interrupted = thread.state === 'running' && props.waits.some((wait) => wait.card.kind === 'error' && wait.card.restart);
  const resumed = useRef(false);
  useEffect(() => {
    if (!interrupted || resumed.current) return;
    resumed.current = true;
    void run(['thread', 'resume', id]);
  }, [interrupted, run, id]);

  async function archive() {
    const reply = await run(['thread', 'archive', id]);
    if (reply.confirm) setArchiving(reply.confirm);
  }

  useEffect(() => {
    if (!chat) return;
    // The capture phase comes before the terminal, which would type the key into the Agent.
    const listener = (event: globalThis.KeyboardEvent) => {
      if (!event.ctrlKey || event.code !== 'Backquote') return;
      event.preventDefault();
      event.stopPropagation();
      setView((current) => (current === 'chat' ? 'terminal' : 'chat'));
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [chat]);

  return (
    <div className="thread-pane">
      <header className="thread-head">
        <h2 className="grow">{thread.title}</h2>
        <span className="chip" title="Branch">
          <Icon name="branch" size={13} /> {thread.branch}
        </span>
        <span className="chip faint">{props.agent?.displayName ?? thread.agent}</span>
        {chat && (
          <div className="seg" role="group" aria-label="View" title="Ctrl+` switches the view">
            <button className={shown === 'chat' ? 'on' : ''} aria-pressed={shown === 'chat'} onClick={() => setView('chat')}>
              Chat
            </button>
            <button className={shown === 'terminal' ? 'on' : ''} aria-pressed={shown === 'terminal'} onClick={() => setView('terminal')}>
              Terminal
            </button>
          </div>
        )}
        {thread.state === 'running' ? (
          <button className="btn" onClick={() => void props.run(['thread', 'stop', id])}>
            <Icon name="stop" size={12} /> Stop
          </button>
        ) : (
          <button className="btn" onClick={() => void props.run(['thread', 'resume', id])}>
            <Icon name="play" size={12} /> Resume
          </button>
        )}
        <button className="btn" title="Stop the Agent and remove the Thread worktree; the branch stays" onClick={() => void archive()}>
          <Icon name="archive" size={12} /> Archive
        </button>
      </header>
      {archiving && <ArchiveDialog thread={thread} confirm={archiving} onClose={() => setArchiving(null)} />}
      {props.agent?.chat === true && thread.readerDrift !== null && (
        <div className="drift" role="status">
          <Icon name="warn" size={13} /> The Chat view is off for this Thread: Primum does not know the {thread.readerDrift} format of this
          Agent version. The Terminal view shows everything.
        </div>
      )}
      {shown === 'chat' ? (
        <div className="conv">
          <ChatView turns={turns}>
            {props.waits.length > 0 && <NeedsMeCards threadId={thread.id} waits={props.waits} run={props.run} onTerminal={() => setView('terminal')} />}
          </ChatView>
          <PromptBox threadId={thread.id} kind={props.promptBox} run={props.run} onTerminal={() => setView('terminal')} />
        </div>
      ) : (
        <TerminalView threadId={thread.id} onResume={() => void props.run(['thread', 'resume', id])} />
      )}
    </div>
  );
}

function NewThreadDialog(props: {
  project: SnapshotProject;
  agents: SnapshotAgent[];
  onClose(): void;
  onStart(argv: string[]): Promise<CliReply>;
}) {
  const [title, setTitle] = useState('');
  const [agent, setAgent] = useState(props.agents[0]?.id ?? '');
  const [base, setBase] = useState(props.project.defaultBranch ?? '');
  const [branch, setBranch] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);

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
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <form className="modal" role="dialog" aria-label="New thread" onSubmit={submit}>
        <div className="modal-head">
          <h2>New thread in {props.project.name}</h2>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Title</span>
            <input value={title} autoFocus placeholder="What should the Agent do?" onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="field">
            <span>Agent</span>
            <select value={agent} onChange={(event) => setAgent(event.target.value)}>
              {props.agents.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.displayName}
                </option>
              ))}
            </select>
          </label>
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
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || title.trim() === '' || agent === ''}>
            {busy ? <span className="spin" /> : null} Start
          </button>
        </div>
      </form>
    </div>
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

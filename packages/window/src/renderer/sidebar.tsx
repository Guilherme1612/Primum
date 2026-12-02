import { useState } from 'react';
import type { SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import { Icon, ProjectMark } from './icons.tsx';

// The Threads by Project, with the pinned live Threads first in their own group. The search
// is a view change, not a Command: it keeps the Threads whose title or branch holds the
// text, and every Thread of a Project whose name holds it.
export function Sidebar(props: {
  projects: SnapshotProject[];
  threads: SnapshotThread[];
  openThreadId: number | null;
  onOpenThread(id: number): void;
  onNewThread(project: SnapshotProject): void;
  onThreadMenu(thread: SnapshotThread, left: number, top: number): void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [query, setQuery] = useState('');
  const toggle = (projectId: number) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });

  const words = query.trim().toLowerCase();
  const searching = words !== '';
  const has = (text: string) => text.toLowerCase().includes(words);
  const projectName = new Map(props.projects.map((project) => [project.id, project.name]));
  const shown = props.threads.filter((thread) => !searching || has(thread.title) || has(thread.branch) || has(projectName.get(thread.projectId) ?? ''));
  const pinned = shown.filter((thread) => thread.pinned && thread.state !== 'archived');

  const row = (thread: SnapshotThread, where?: string) => (
    <button
      key={thread.id}
      className={`thread${thread.state === 'archived' ? ' archived' : ''}${thread.id === props.openThreadId ? ' on' : ''}`}
      aria-current={thread.id === props.openThreadId ? 'page' : undefined}
      onClick={() => props.onOpenThread(thread.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        if (thread.state !== 'archived') props.onThreadMenu(thread, event.clientX, event.clientY);
      }}
    >
      <StatusMark status={thread.status} />
      <span className="thread-title">{thread.title}</span>
      <small className="thread-branch">{where === undefined ? thread.branch : `${where} · ${thread.branch}`}</small>
    </button>
  );

  const sections = props.projects.flatMap((project) => {
    const threads = shown.filter((thread) => thread.projectId === project.id);
    const live = threads.filter((thread) => thread.state !== 'archived' && !thread.pinned);
    const liveCount = threads.filter((thread) => thread.state !== 'archived').length;
    const archived = threads.filter((thread) => thread.state === 'archived');
    // A search shows a Project only for the rows under it; a pinned match shows in Pinned.
    if (searching && live.length === 0 && archived.length === 0) return [];
    const open = searching || expanded.has(project.id) || archived.some((thread) => thread.id === props.openThreadId);
    return [
      <section className="sec" key={project.id} aria-label={project.name}>
        <div className="sec-head">
          <ProjectMark id={project.id} icon={project.icon} size={20} />
          <h3 className="sec-name">{project.name}</h3>
          {project.pinned && (
            <span className="pinmark" title="Pinned" aria-label="Pinned">
              <Icon name="pin" size={12} />
            </span>
          )}
          <span className="count">{liveCount}</span>
          <button className="iconbtn" aria-label={`New thread in ${project.name}`} title="New thread" onClick={() => props.onNewThread(project)}>
            <Icon name="plus" size={14} />
          </button>
        </div>
        {live.length === 0 && !searching && (
          <div className="empty-row">{liveCount > 0 ? 'Its live threads are pinned.' : archived.length === 0 ? 'No threads yet.' : 'No live threads.'}</div>
        )}
        {live.map((thread) => row(thread))}
        {archived.length > 0 && (
          <>
            <button className="archived-toggle" aria-expanded={open} onClick={() => toggle(project.id)}>
              <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} /> Archived ({archived.length})
            </button>
            {open && archived.map((thread) => row(thread))}
          </>
        )}
      </section>,
    ];
  });

  return (
    <aside id="side" aria-label="Threads">
      <input
        className="side-search"
        type="search"
        aria-label="Search threads"
        placeholder="Search threads"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => event.key === 'Escape' && setQuery('')}
      />
      {(!searching || pinned.length > 0) && (
        <section className="sec" aria-label="Pinned">
          <div className="sec-head plain">
            <Icon name="pin" size={12} />
            <h3 className="sec-label">Pinned</h3>
          </div>
          {pinned.length === 0 && <div className="empty-row">No pinned threads.</div>}
          {pinned.map((thread) => row(thread, projectName.get(thread.projectId)))}
        </section>
      )}
      {sections}
      {searching && shown.length === 0 && <div className="empty-row">No thread matches.</div>}
    </aside>
  );
}

export function StatusMark({ status }: { status: SnapshotThread['status'] }) {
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

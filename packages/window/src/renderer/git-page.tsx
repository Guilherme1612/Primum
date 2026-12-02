import { useEffect, useReducer, useState, type FormEvent, type ReactNode } from 'react';
import { gitRules, type Confirm, type StepKind } from '@primum/server/git-rules';
import type { GitView, Lane, LaneCommit } from '@primum/server/git-view';
import type { SnapshotProject, SnapshotThread } from '@primum/server/snapshot';
import type { CliReply } from '../api.ts';
import { Icon, ProjectMark } from './icons.tsx';
import { closeOnEscape } from './keys.ts';
import { PullRequestRow } from './pull-request.tsx';
import { confirmed, StepDialog } from './step-dialog.tsx';

type Run = (argv: string[]) => Promise<CliReply>;

const undoShownMs = 10_000;

export function GitPage(props: { projects: SnapshotProject[]; threads: SnapshotThread[]; run: Run }) {
  const [chosen, setChosen] = useState<number | null>(null);
  const project = props.projects.find((one) => one.id === chosen) ?? props.projects[0];
  if (!project) {
    return (
      <div className="empty">
        <h2>No projects yet</h2>
        <p>Add a folder that you cloned from a repo, then its branches show here.</p>
      </div>
    );
  }
  return (
    <div className="git-page">
      {props.projects.length > 1 && (
        <div className="seg git-projects" role="group" aria-label="Project">
          {props.projects.map((one) => (
            <button key={one.id} className={one.id === project.id ? 'on' : ''} aria-pressed={one.id === project.id} onClick={() => setChosen(one.id)}>
              {one.name}
            </button>
          ))}
        </div>
      )}
      <ProjectGit key={project.id} project={project} threads={props.threads.filter((thread) => thread.projectId === project.id)} run={props.run} />
    </div>
  );
}

type Asking = { argv: string[]; confirm: Confirm };
type Loaded = { view: GitView | null; loadProblem: string | null; loadCount: number };
type Naming = { kind: 'create' } | { kind: 'rename'; branch: string };
type Picked = { lane: Lane; commit: LaneCommit; left: number; top: number };

// A failed load keeps the last view on the page, under the problem.
function loaded(old: Loaded, got: GitView | { problem: string }): Loaded {
  return 'problem' in got ? { ...old, loadProblem: got.problem } : { view: got, loadProblem: null, loadCount: old.loadCount + 1 };
}

function ProjectGit(props: { project: SnapshotProject; threads: SnapshotThread[]; run: Run }) {
  const { project } = props;
  const [{ view, loadProblem, loadCount }, show] = useReducer(loaded, { view: null, loadProblem: null, loadCount: 0 });
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<Lane | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [undo, setUndo] = useState<{ id: number; text: string } | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [naming, setNaming] = useState<Naming | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);

  const threadKey = props.threads.map((thread) => `${thread.id}:${thread.branch}`).join(',');
  useEffect(() => {
    let live = true;
    setFetching(true);
    void window.primum.gitView(project.id, true).then((got) => {
      if (!live) return;
      setFetching(false);
      show(got);
    });
    return () => {
      live = false;
    };
  }, [project.id, threadKey, show]);

  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), undoShownMs);
    return () => clearTimeout(timer);
  }, [undo]);

  async function load(fetch: boolean) {
    if (fetch) setFetching(true);
    show(await window.primum.gitView(project.id, fetch));
    if (fetch) setFetching(false);
  }

  async function step(argv: string[]): Promise<CliReply> {
    setBusy(true);
    const reply = await props.run(argv).finally(() => setBusy(false));
    if (reply.confirm) setAsking({ argv, confirm: reply.confirm });
    else {
      setAsking(null);
      if (reply.undo !== undefined) setUndo({ id: reply.undo, text: reply.stdout.split('\n')[0] ?? '' });
      else if (reply.exitCode === 0) setUndo(null);
    }
    await load(false);
    return reply;
  }

  async function takeBack(id: number) {
    setUndo(null);
    await step(['undo', String(id)]);
  }

  const lanes = view?.lanes ?? [];
  return (
    <>
      <header className="git-head">
        <ProjectMark id={project.id} icon={project.icon} size={20} />
        <h2 className="grow">Git · {project.name}</h2>
        {view?.fetchProblem && (
          <span className="chip warn" role="status" title={view.fetchProblem}>
            <Icon name="warn" size={12} /> Fetch failed: {view.fetchProblem}
          </span>
        )}
        <button className="btn sm" disabled={fetching} onClick={() => void load(true)}>
          {fetching ? <span className="spin" /> : null} Fetch
        </button>
        <button className="btn sm" onClick={() => setNaming({ kind: 'create' })}>
          <Icon name="plus" size={12} /> New branch
        </button>
        <button className="btn sm" onClick={() => setRulesOpen(true)}>
          Git rules
        </button>
      </header>
      <div className="lanes" aria-busy={busy || fetching}>
        {loadProblem && (
          <p className="refusal lanes-note" role="alert">
            {loadProblem}
          </p>
        )}
        {!view && !loadProblem && <div className="empty-row">Reading the branches…</div>}
        {lanes.map((lane) => (
          <LaneRow
            key={lane.branch}
            lane={lane}
            remote={view?.remote ?? project.remote}
            busy={busy}
            onStep={(argv) => void step(argv)}
            onCommit={() => setSheet(lane)}
            onRename={() => setNaming({ kind: 'rename', branch: lane.branch })}
            onPick={(commit, button) => {
              const box = button.getBoundingClientRect();
              setPicked({ lane, commit, left: Math.min(box.left, window.innerWidth - 260), top: box.bottom + 4 });
            }}
            projectName={project.name}
          >
            {view?.host && lane.threadId !== null && (
              <PullRequestRow
                threadId={lane.threadId}
                title={props.threads.find((thread) => thread.id === lane.threadId)?.title ?? lane.branch}
                remote={view.remote}
                loadCount={loadCount}
                busy={busy}
                step={step}
              />
            )}
          </LaneRow>
        ))}
      </div>
      {picked && (
        <CommitMenu
          picked={picked}
          onClose={() => setPicked(null)}
          onRevert={(argv) => {
            setPicked(null);
            void step(argv);
          }}
        />
      )}
      {sheet && (
        <CommitSheet
          lane={lanes.find((lane) => lane.branch === sheet.branch) ?? sheet}
          remote={view?.remote ?? project.remote}
          askOutward={project.askOutward}
          onClose={() => setSheet(null)}
          onCommit={async (argv) => {
            const reply = await step(argv);
            if (reply.exitCode === 0) setSheet(null);
          }}
        />
      )}
      {asking && (
        <StepDialog
          confirm={asking.confirm}
          busy={busy}
          onClose={() => setAsking(null)}
          onConfirm={() => void step(confirmed(asking.argv, asking.confirm))}
        />
      )}
      {rulesOpen && <RulesDialog project={project} run={props.run} onClose={() => setRulesOpen(false)} />}
      {naming && (
        <BranchDialog
          naming={naming}
          defaultBranch={project.defaultBranch}
          onClose={() => setNaming(null)}
          onSubmit={async (argv) => {
            const reply = await step(argv);
            if (reply.exitCode === 0) setNaming(null);
          }}
          projectName={project.name}
        />
      )}
      {undo && (
        <div className="toast undo" role="status" aria-label="Undo">
          <span className="grow">{undo.text}</span>
          <button className="btn sm" onClick={() => void takeBack(undo.id)}>
            Undo
          </button>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setUndo(null)}>
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
    </>
  );
}

const roleNames = { base: 'Default branch', thread: 'Thread', branch: 'Branch' } as const;

function LaneRow(props: {
  lane: Lane;
  remote: string;
  busy: boolean;
  projectName: string;
  onStep(argv: string[]): void;
  onCommit(): void;
  onRename(): void;
  onPick(commit: LaneCommit, button: HTMLElement): void;
  children?: ReactNode;
}) {
  const { lane } = props;
  const thread = lane.threadId === null ? null : String(lane.threadId);
  const changed = lane.changes?.length ?? 0;
  const unpushed = lane.commits.some((commit) => !commit.pushed);
  const commits = [...lane.commits].reverse();
  return (
    <section className={`lane ${lane.role}`} aria-label={lane.branch}>
      <div className="lane-info">
        <div className="lane-name">
          <Icon name="branch" size={13} />
          <span className="mono">{lane.branch}</span>
          <span className="chip faint">{thread ? `Thread ${thread}` : roleNames[lane.role]}</span>
        </div>
        <div className="lane-sub faint">
          {lane.against && (
            <span aria-label={`${lane.ahead} ahead of and ${lane.behind} behind ${lane.against}`} title={`Against ${lane.against}`}>
              ↑{lane.ahead} ↓{lane.behind} {lane.against}
            </span>
          )}
          <span>{lane.pushed ? `on ${props.remote}` : 'local only'}</span>
          {changed > 0 && <span className="changed">{changed} changed</span>}
          {lane.skipped.length > 0 && <span title={lane.skipped.join('\n')}>{lane.skipped.length} nested skipped</span>}
        </div>
      </div>
      <div className="lane-track" role="list" aria-label={`Commits of ${lane.branch}`}>
        {commits.length === 0 && <span className="faint small">No commits of its own.</span>}
        {commits.map((commit) => (
          <span role="listitem" key={commit.sha}>
            <button
              className={commit.pushed ? 'dot pushed' : 'dot'}
              aria-label={`${commit.short} ${commit.subject}${commit.pushed ? '' : ' (local)'}`}
              title={`${commit.short} ${commit.subject}`}
              disabled={lane.role !== 'thread'}
              onClick={(event) => props.onPick(commit, event.currentTarget)}
            />
          </span>
        ))}
      </div>
      <div className="lane-actions">
        {thread && (
          <>
            <button className="btn sm" disabled={props.busy || changed === 0} onClick={props.onCommit}>
              Commit…
            </button>
            {unpushed && (
              <button className="btn sm" disabled={props.busy} onClick={() => props.onStep(['push', thread])}>
                Push
              </button>
            )}
            {lane.behind > 0 && lane.against && (
              <>
                <button className="btn sm" disabled={props.busy} onClick={() => props.onStep(['merge-base', thread])}>
                  Merge {lane.against} in
                </button>
                <button className="btn sm" disabled={props.busy} onClick={() => props.onStep(['rebase', thread])}>
                  Rebase
                </button>
              </>
            )}
            {changed > 0 && (
              <button className="btn sm danger" disabled={props.busy} onClick={() => props.onStep(['discard', thread])}>
                Discard changes
              </button>
            )}
          </>
        )}
        {lane.role !== 'base' && (
          <button className="btn sm" disabled={props.busy} onClick={props.onRename}>
            Rename…
          </button>
        )}
        {lane.role === 'branch' && (
          <button className="btn sm" disabled={props.busy} onClick={() => props.onStep(['branch', 'delete', props.projectName, lane.branch])}>
            Delete
          </button>
        )}
      </div>
      {props.children}
    </section>
  );
}

function CommitMenu(props: { picked: Picked; onClose(): void; onRevert(argv: string[]): void }) {
  const { lane, commit, left, top } = props.picked;
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);
  return (
    <>
      <div className="pop-back" onClick={props.onClose} />
      <div className="menu" role="menu" aria-label={`Commit ${commit.short}`} style={{ left, top }}>
        <div className="mhead">
          <b>{commit.subject}</b>
          <small>
            {commit.short} · {commit.pushed ? 'pushed' : 'local'}
          </small>
        </div>
        <button role="menuitem" className="mi" autoFocus onClick={() => props.onRevert(['revert', commit.sha, String(lane.threadId)])}>
          Revert {commit.short}
        </button>
      </div>
    </>
  );
}

function CommitSheet(props: {
  lane: Lane;
  remote: string;
  askOutward: boolean;
  onClose(): void;
  onCommit(argv: string[]): Promise<void>;
}) {
  const { lane } = props;
  const [message, setMessage] = useState('');
  const [push, setPush] = useState(!props.askOutward);
  const [busy, setBusy] = useState(false);
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const files = lane.changes ?? [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    await props.onCommit(['commit', String(lane.threadId), '--message', message.trim(), ...(push ? ['--push'] : [])]).finally(() => setBusy(false));
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <form className="modal wide" role="dialog" aria-label={`Commit on ${lane.branch}`} onSubmit={submit}>
        <div className="modal-head">
          <h2>Commit on {lane.branch}</h2>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Message</span>
            <textarea rows={3} value={message} autoFocus onChange={(event) => setMessage(event.target.value)} />
          </label>
          <div className="field">
            <span>{files.length === 1 ? '1 changed file' : `${files.length} changed files`}</span>
            <ul className="files mono">
              {files.map((file) => (
                <li key={file.path}>
                  <span className="code">{file.code.trim() || 'M'}</span> {file.path}
                </li>
              ))}
            </ul>
          </div>
          {lane.skipped.length > 0 && (
            <div className="field">
              <span>Skipped: a nested worktree or repo is never staged</span>
              <ul className="files mono faint">
                {lane.skipped.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={push} onChange={(event) => setPush(event.target.checked)} />
            Then push to {props.remote}
          </label>
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || message.trim() === '' || files.length === 0}>
            {busy ? <span className="spin" /> : null} {push ? 'Commit and push' : 'Commit'}
          </button>
        </div>
      </form>
    </div>
  );
}

const kindNames: Record<StepKind, string> = {
  local: 'Runs at once; Undo takes it back',
  outward: '',
  'always-ask': 'Always asks first',
  'not-offered': 'Not offered',
};

function RulesDialog(props: { project: SnapshotProject; run: Run; onClose(): void }) {
  const { project, onClose } = props;
  const [busy, setBusy] = useState(false);
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const outward = project.askOutward ? 'Asks first (the setting is on)' : 'Runs at once (the setting is off)';

  async function toggle(on: boolean) {
    setBusy(true);
    await props.run(['project', 'set', project.name, '--ask-outward', on ? 'on' : 'off']).finally(() => setBusy(false));
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <div className="modal wide" role="dialog" aria-label="Git rules">
        <div className="modal-head">
          <h2>Git rules · {project.name}</h2>
          <button className="iconbtn" aria-label="Close" onClick={props.onClose}>
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="modal-body">
          <label className="check">
            <input type="checkbox" checked={project.askOutward} disabled={busy} onChange={(event) => void toggle(event.target.checked)} />
            Ask before outward steps (push, pull request, merge)
          </label>
          <table className="rules">
            <thead>
              <tr>
                <th>Step</th>
                <th>Rule</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(gitRules).map(([id, rule]) => (
                <tr key={id} className={rule.kind}>
                  <td>{rule.name}</td>
                  <td>{rule.kind === 'outward' ? outward : kindNames[rule.kind]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function BranchDialog(props: {
  naming: Naming;
  defaultBranch: string | null;
  projectName: string;
  onClose(): void;
  onSubmit(argv: string[]): Promise<void>;
}) {
  const { naming, onClose } = props;
  const [name, setName] = useState(naming.kind === 'rename' ? naming.branch : '');
  const [from, setFrom] = useState(props.defaultBranch ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const title = naming.kind === 'create' ? 'New branch' : `Rename ${naming.branch}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    await props
      .onSubmit(
        naming.kind === 'create'
          ? ['branch', 'create', props.projectName, name.trim(), ...(from.trim() === '' ? [] : ['--from', from.trim()])]
          : ['branch', 'rename', props.projectName, naming.branch, name.trim()],
      )
      .finally(() => setBusy(false));
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <form className="modal" role="dialog" aria-label={title} onSubmit={submit}>
        <div className="modal-head">
          <h2>{title}</h2>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Name</span>
            <input value={name} autoFocus onChange={(event) => setName(event.target.value)} />
          </label>
          {naming.kind === 'create' && (
            <label className="field">
              <span>From</span>
              <input value={from} onChange={(event) => setFrom(event.target.value)} />
            </label>
          )}
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || name.trim() === ''}>
            {naming.kind === 'create' ? 'Create' : 'Rename'}
          </button>
        </div>
      </form>
    </div>
  );
}

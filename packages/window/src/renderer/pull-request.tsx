import { useEffect, useState, type FormEvent } from 'react';
import { bodyMost, type Check, type MergeMethod, type OpenPullRequest, type PullRequest, type PullRequestView } from '@primum/server/pull-request-view';
import type { CliReply } from '../api.ts';
import { closeOnEscape } from './keys.ts';
import { Icon } from './icons.tsx';

type Step = (argv: string[]) => Promise<CliReply>;

type Shown =
  | { kind: 'loading' }
  | { kind: 'problem'; problem: string }
  | { kind: 'none'; view: PullRequestView }
  | { kind: 'pull-request'; view: PullRequestView; pullRequest: PullRequest };

type Opened =
  | { kind: 'form'; view: PullRequestView; editing: OpenPullRequest | null }
  | { kind: 'merge'; view: PullRequestView; pullRequest: OpenPullRequest }
  | null;

function shownOf(got: PullRequestView | { problem: string }): Shown {
  if ('problem' in got) return { kind: 'problem', problem: got.problem };
  return got.pullRequest ? { kind: 'pull-request', view: got, pullRequest: got.pullRequest } : { kind: 'none', view: got };
}

const settleAsked = new Set<string>();

const methodNames: Record<MergeMethod, string> = { merge: 'Merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge' };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function stateOf(pullRequest: PullRequest): string {
  return pullRequest.state === 'open' && pullRequest.draft ? 'draft' : pullRequest.state;
}

function checksLine(checks: Check[]): string {
  const counted = (['passed', 'failed', 'pending'] as const)
    .map((state) => ({ state, count: checks.filter((check) => check.state === state).length }))
    .filter(({ count }) => count > 0);
  return counted.length === 0 ? 'no checks' : `checks ${counted.map(({ state, count }) => `${count} ${state}`).join(', ')}`;
}

export function PullRequestRow(props: { threadId: number; title: string; remote: string; loadCount: number; busy: boolean; step: Step }) {
  const { threadId, loadCount } = props;
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  const [opened, setOpened] = useState<Opened>(null);
  const [said, setSaid] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void window.primum.pullRequest(threadId).then((got) => {
      if (live) setShown(shownOf(got));
    });
    return () => {
      live = false;
    };
  }, [threadId, loadCount]);

  async function stepAndShowReply(argv: string[]): Promise<CliReply> {
    setSaid(null);
    const reply = await props.step(argv);
    if (reply.exitCode === 0) setSaid(reply.stdout.trim() || null);
    return reply;
  }

  const merged = shown.kind === 'pull-request' && shown.pullRequest.state === 'merged' ? `${threadId}:${shown.pullRequest.headCommit}` : null;
  useEffect(() => {
    if (merged === null || settleAsked.has(merged)) return;
    settleAsked.add(merged);
    void stepAndShowReply(['pr', 'status', String(threadId)]);
  }, [merged, threadId, stepAndShowReply]);

  async function openInBrowser() {
    setSaid(await window.primum.openPullRequest(threadId));
  }

  return (
    <>
      <div className="lane-pr" role="group" aria-label="Pull request">
        <Summary shown={shown} busy={props.busy} onOpen={() => void openInBrowser()} onDialog={setOpened} />
        {said !== null && (
          <span className="said" role="status" title={said}>
            {said}
          </span>
        )}
      </div>
      {opened?.kind === 'form' && (
        <PullRequestForm
          view={opened.view}
          editing={opened.editing}
          title={props.title}
          remote={props.remote}
          onClose={() => setOpened(null)}
          onSend={async (argv) => {
            const reply = await props.step(argv);
            if (reply.exitCode === 0) setOpened(null);
          }}
        />
      )}
      {opened?.kind === 'merge' && (
        <MergeDialog
          view={opened.view}
          pullRequest={opened.pullRequest}
          remote={props.remote}
          busy={props.busy}
          onClose={() => setOpened(null)}
          onMerge={async (method) => {
            const reply = await stepAndShowReply(['pr', 'merge', String(threadId), '--method', method, '--yes']);
            if (reply.exitCode === 0) setOpened(null);
          }}
        />
      )}
    </>
  );
}

function Summary(props: { shown: Shown; busy: boolean; onOpen(): void; onDialog(opened: Opened): void }) {
  const { shown } = props;
  switch (shown.kind) {
    case 'loading':
      return <span className="faint">Reading the pull request…</span>;
    case 'problem':
      return (
        <span className="refusal" title={shown.problem}>
          {shown.problem}
        </span>
      );
    case 'none':
      return (
        <>
          <span className="faint grow">No pull request on {shown.view.host} yet.</span>
          <button className="btn sm" disabled={props.busy} onClick={() => props.onDialog({ kind: 'form', view: shown.view, editing: null })}>
            Open pull request
          </button>
        </>
      );
    case 'pull-request': {
      const { view, pullRequest } = shown;
      const open = pullRequest.state === 'open' ? pullRequest : null;
      const summary = `${plural(pullRequest.approvals.length, 'approval')} · ${checksLine(pullRequest.checks)}`;
      return (
        <>
          <span className="pr-what grow" title={pullRequest.title}>
            <span className="mono">#{pullRequest.number}</span> <span className={`pr-state ${stateOf(pullRequest)}`}>{stateOf(pullRequest)}</span> · {pullRequest.title}
          </span>
          <span className="faint" title={summary}>
            {summary}
          </span>
          <button className="btn sm" onClick={props.onOpen}>
            Open in browser
          </button>
          {open && (
            <>
              <button className="btn sm" disabled={props.busy} onClick={() => props.onDialog({ kind: 'form', view, editing: open })}>
                Edit…
              </button>
              <button className="btn sm" disabled={props.busy} onClick={() => props.onDialog({ kind: 'merge', view, pullRequest: open })}>
                Merge…
              </button>
            </>
          )}
          {pullRequest.state === 'closed' && (
            <button className="btn sm" disabled={props.busy} onClick={() => props.onDialog({ kind: 'form', view, editing: null })}>
              Open pull request
            </button>
          )}
        </>
      );
    }
    default: {
      const _exhaustive: never = shown;
      return _exhaustive;
    }
  }
}

function PullRequestForm(props: {
  view: PullRequestView;
  editing: OpenPullRequest | null;
  title: string;
  remote: string;
  onClose(): void;
  onSend(argv: string[]): Promise<void>;
}) {
  const { view, editing, onClose } = props;
  const [title, setTitle] = useState(editing?.title ?? props.title);
  const [body, setBody] = useState(editing?.body ?? '');
  const [draft, setDraft] = useState(editing?.draft ?? false);
  const [busy, setBusy] = useState(false);
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const heading = editing ? `Edit the pull request #${editing.number}` : `Open a pull request from ${view.branch}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    await props
      .onSend([
        'pr',
        'create',
        String(view.threadId),
        `--title=${title.trim()}`,
        ...(editing || body.trim() !== '' ? [`--body=${body}`] : []),
        ...(draft ? ['--draft'] : []),
        '--yes',
      ])
      .finally(() => setBusy(false));
  }

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <form className="modal wide" role="dialog" aria-label={heading} onSubmit={submit}>
        <div className="modal-head">
          <h2>{heading}</h2>
        </div>
        <div className="modal-body">
          <label className="field">
            <span>Title</span>
            <input value={title} maxLength={200} autoFocus onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="field">
            <span>Body</span>
            <textarea rows={6} value={body} maxLength={bodyMost} onChange={(event) => setBody(event.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} />
            Draft
          </label>
          <p className="pr-where">
            Pushes {view.branch} to <span className="mono">{props.remote}</span> when it has new commits, then{' '}
            {editing ? `updates the pull request #${editing.number}` : `opens a pull request into ${view.base}`} on {view.host}.
          </p>
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || title.trim() === ''}>
            {busy ? <span className="spin" /> : null} {editing ? 'Update pull request' : 'Open pull request'}
          </button>
        </div>
      </form>
    </div>
  );
}

function MergeDialog(props: {
  view: PullRequestView;
  pullRequest: OpenPullRequest;
  remote: string;
  busy: boolean;
  onClose(): void;
  onMerge(method: MergeMethod): Promise<void>;
}) {
  const { view, pullRequest, onClose } = props;
  const [method, setMethod] = useState(view.defaultMethod);
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const blocked = pullRequest.blocked ?? (pullRequest.methods.length === 0 ? `${view.host} allows no merge method for it.` : null);
  const heading = `Merge the pull request #${pullRequest.number}`;

  return (
    <div className="modal-back" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <div className="modal wide" role="dialog" aria-label={heading}>
        <div className="modal-head">
          <h2>{heading}</h2>
        </div>
        <div className="modal-body">
          <p>{pullRequest.title}</p>
          <p className="pr-where">
            {view.branch} into {view.base} on {view.host}, remote <span className="mono">{props.remote}</span>
          </p>
          <div className="field">
            <span>Approvals</span>
            <p>{pullRequest.approvals.length === 0 ? 'None yet' : pullRequest.approvals.join(', ')}</p>
          </div>
          <div className="field">
            <span>Checks</span>
            {pullRequest.checks.length === 0 ? (
              <p>None</p>
            ) : (
              <ul className="files pr-checks" aria-label="Checks">
                {pullRequest.checks.map((check, index) => (
                  <li key={`${index}:${check.name}`}>
                    <span className={`pr-check ${check.state}`}>{check.state}</span> {check.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {blocked !== null ? (
            <div className="lost" role="note" aria-label="Why it cannot merge">
              <Icon name="warn" size={13} /> <span>It cannot merge yet. {blocked}</span>
            </div>
          ) : (
            <div className="pr-methods" role="radiogroup" aria-label="Merge method">
              <span>Merge method</span>
              {pullRequest.methods.map((one) => (
                <label key={one} className="check">
                  <input type="radio" name="merge-method" checked={method === one} onChange={() => setMethod(one)} />
                  {methodNames[one]}
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className="grow" />
          <button type="button" className="btn" autoFocus={blocked !== null} onClick={props.onClose}>
            {blocked === null ? 'Cancel' : 'Close'}
          </button>
          {blocked === null && method !== null && (
            <button type="button" className="btn primary" disabled={props.busy} onClick={() => void props.onMerge(method)}>
              Merge
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

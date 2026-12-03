import { useCallback, useEffect, useState } from 'react';
import type { ToolCheck, ToolRow, ToolState } from '@primum/server/tool-check-view';
import type { CliReply } from '../api.ts';
import { Icon } from './icons.tsx';
import { TerminalView } from './terminal-view.tsx';

type Run = (argv: string[]) => Promise<CliReply>;

const stateNames: Record<ToolState, string> = { ready: 'Ready', missing: 'Missing', 'too-old': 'Too old', 'signed-out': 'Signed out', 'off-path': 'Not on the PATH' };
const tones: Record<ToolState, string> = { ready: 'ok', missing: 'warn', 'too-old': 'bad', 'signed-out': 'warn', 'off-path': 'warn' };

// The Tool check: each tool Primum needs, whether it is ready, and a fix for each that is
// not. A page like the Git page; it never blocks the rest of the window.
export function ToolCheckPage(props: { run: Run }) {
  const [check, setCheck] = useState<ToolCheck | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(true);
  // The tool whose sign-in terminal shows under its row.
  const [signingIn, setSigningIn] = useState<string | null>(null);

  const reread = useCallback(async () => {
    setReading(true);
    const got = await window.primum.toolCheck();
    setReading(false);
    if ('problem' in got) {
      setProblem(got.problem);
    } else {
      setCheck(got);
      setProblem(null);
    }
  }, []);
  useEffect(() => {
    void reread();
  }, [reread]);

  async function signIn(tool: string) {
    const reply = await props.run(['sign-in', tool]);
    if (reply.exitCode === 0) setSigningIn(tool);
  }

  // A refusal shows as the window's error toast; a change shows as the row turning Ready.
  async function addToPath() {
    await props.run(['path', 'add']);
    await reread();
  }

  return (
    <div className="git-page tool-page">
      <div className="git-head">
        <h2>Tool check</h2>
        <span className="grow" />
        {reading && <span className="spin" aria-label="Checking" />}
        <button className="btn sm" disabled={reading} onClick={() => void reread()}>
          Check all again
        </button>
      </div>
      <div className="tool-body">
        {problem && (
          <p className="refusal" role="alert">
            {problem}
          </p>
        )}
        {check === null && !problem && <p className="faint">Checking the tools Primum needs…</p>}
        {check && (
          <>
            <div className="tool-list">
              {check.rows.map((row) => (
                <ToolRowView
                  key={row.id}
                  row={row}
                  reading={reading}
                  signingIn={signingIn === row.id}
                  onCheck={() => void reread()}
                  onSignIn={() => void signIn(row.id)}
                  onCloseSignIn={() => setSigningIn(null)}
                  onAddToPath={() => void addToPath()}
                />
              ))}
            </div>
            <section className="tool-changes" aria-label="What Primum changes on this machine">
              <h3>What Primum changes on this machine</h3>
              <ul>
                {check.changes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <p className="faint">To set up a new machine step by step, read docs/getting-started.md in the Primum repo.</p>
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function ToolRowView(props: {
  row: ToolRow;
  reading: boolean;
  signingIn: boolean;
  onCheck(): void;
  onSignIn(): void;
  onCloseSignIn(): void;
  onAddToPath(): void;
}) {
  const { row } = props;
  return (
    <section className="tool-row" aria-label={row.name}>
      <div className="tool-head">
        <b>{row.name}</b>
        {row.version !== null && <span className="mono faint">{row.version}</span>}
        <span className={`chip ${tones[row.state]}`}>{stateNames[row.state]}</span>
        <span className="grow" />
        {row.fix === 'sign-in' && (
          <button className="btn sm" onClick={props.onSignIn}>
            <Icon name="terminal" size={13} /> Sign in
          </button>
        )}
        {row.fix === 'path-add' && (
          <button className="btn sm" onClick={props.onAddToPath}>
            Add primum to my PATH
          </button>
        )}
        {row.state !== 'ready' && (
          <button className="btn sm" disabled={props.reading} onClick={props.onCheck}>
            {props.reading ? <span className="spin" /> : null} Check again
          </button>
        )}
      </div>
      {row.text !== null && <p className="tool-hint">{row.text}</p>}
      {row.command !== null && <CommandLine text={row.command} />}
      {props.signingIn && (
        <div className="tool-term">
          <div className="shell-head">
            <Icon name="terminal" size={13} /> <span className="grow">Sign-in of {row.id}</span>
            <button className="btn sm" onClick={props.onCloseSignIn}>
              Close
            </button>
          </div>
          <TerminalView target={{ kind: 'sign-in', tool: row.id }} onResume={null} exitText="The sign-in ended" />
        </div>
      )}
    </section>
  );
}

function CommandLine(props: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="tool-cmd">
      <code className="mono">{props.text}</code>
      <button
        className="btn sm"
        onClick={() =>
          void window.primum.copy(props.text).then((done) => {
            setCopied(done);
          })
        }
      >
        {copied ? <Icon name="check" size={13} /> : null} Copy
      </button>
    </div>
  );
}

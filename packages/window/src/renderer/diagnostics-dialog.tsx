import { useState } from 'react';
import { Icon } from './icons.tsx';
import { Modal, useSubmit } from './modal.tsx';

// Save diagnostics: the main process writes the Diagnostics bundle to Downloads and shows
// it in the file manager. Crash dumps go in only when the user ticks Add crash dumps.
export function DiagnosticsDialog(props: { onClose(): void }) {
  const [crashDumps, setCrashDumps] = useState(false);
  const { busy, refusal, submit } = useSubmit(() => window.primum.saveDiagnostics(crashDumps), props.onClose);

  return (
    <Modal
      label="Save diagnostics"
      onClose={props.onClose}
      onSubmit={submit}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            Save
          </button>
        </>
      }
    >
      <p>
        Primum saves a zip file to your Downloads folder: the logs of the last 3 days, the versions of Primum and its tools, and settings.json. The logs hold
        names and numbers, never a prompt, terminal output or file content. Primum sends nothing; you choose who gets the file.
      </p>
      <label className="check">
        <input type="checkbox" checked={crashDumps} onChange={(event) => setCrashDumps(event.target.checked)} /> Add crash dumps
      </label>
      {crashDumps && (
        <div className="caution" role="note" aria-label="Crash dump warning">
          <Icon name="warn" size={15} />
          <span>
            A crash dump is a copy of the window's memory at the crash. It can hold text that was on the screen: prompts, code, terminal output. Send it only to a
            person you trust.
          </span>
        </div>
      )}
      {refusal && (
        <p className="refusal" role="alert">
          {refusal}
        </p>
      )}
    </Modal>
  );
}

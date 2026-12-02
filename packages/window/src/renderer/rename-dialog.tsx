import { useState } from 'react';
import type { CliReply } from '../api.ts';
import { Modal, useSubmit } from './modal.tsx';

// Renames a Project or a Thread: `title` names the dialog, `field` the one input.
export function RenameDialog(props: { title: string; field: string; value: string; onClose(): void; onRename(value: string): Promise<CliReply> }) {
  const [value, setValue] = useState(props.value);
  const { busy, refusal, submit } = useSubmit(async () => {
    const reply = await props.onRename(value.trim());
    return reply.exitCode === 0 ? null : reply.stderr.trim();
  }, props.onClose);

  return (
    <Modal
      label={props.title}
      onClose={props.onClose}
      onSubmit={submit}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || value.trim() === ''}>
            Rename
          </button>
        </>
      }
    >
      <label className="field">
        <span>{props.field}</span>
        <input value={value} autoFocus onFocus={(event) => event.currentTarget.select()} onChange={(event) => setValue(event.target.value)} />
      </label>
      {refusal && (
        <p className="refusal" role="alert">
          {refusal}
        </p>
      )}
    </Modal>
  );
}

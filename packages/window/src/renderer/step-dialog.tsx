import type { Confirm } from '@primum/server/git-rules';
import { Icon } from './icons.tsx';
import { Modal } from './modal.tsx';

export function confirmed(argv: readonly string[], confirm: Confirm): string[] {
  return [...argv, ...confirm.yes.filter((option) => !argv.includes(option))];
}

export function StepDialog(props: { confirm: Confirm; busy: boolean; onClose(): void; onConfirm(): void }) {
  const { confirm } = props;
  return (
    <Modal
      label={confirm.step}
      size="wide"
      onClose={props.onClose}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" autoFocus onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" className={confirm.lost === null ? 'btn primary' : 'btn primary danger'} disabled={props.busy} onClick={props.onConfirm}>
            {confirm.ok}
          </button>
        </>
      }
    >
      {confirm.remote !== null && (
        <p>
          <span className="faint">Remote: </span>
          <span className="mono">{confirm.remote}</span>
        </p>
      )}
      {confirm.lost !== null && (
        <div className="lost" role="note" aria-label="What is lost">
          <Icon name="warn" size={13} /> <span>Lost: {confirm.lost}</span>
        </div>
      )}
      <div className="field">
        <span>Git runs</span>
        <pre className="gitcmds mono">{confirm.git.join('\n')}</pre>
      </div>
    </Modal>
  );
}

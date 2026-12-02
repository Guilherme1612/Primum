import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { closeOnEscape } from './keys.ts';

// The shell of every dialog: the backdrop that closes on a click outside, Escape, the head
// with `title` (the `label` when none), the body, and the foot. With `onSubmit` the panel is
// a form. `quick` is a list that starts with an input: it has no head and no foot.
export function Modal(props: {
  label: string;
  title?: string;
  size?: 'wide' | 'quick';
  closeButton?: boolean;
  foot?: ReactNode;
  onClose(): void;
  onSubmit?(event: FormEvent): void;
  children: ReactNode;
}) {
  const { onClose } = props;
  useEffect(() => closeOnEscape(onClose), [onClose]);
  const quick = props.size === 'quick';
  const panel = { className: props.size ? `modal ${props.size}` : 'modal', role: 'dialog', 'aria-label': props.label };
  const inside = quick ? (
    props.children
  ) : (
    <>
      <div className="modal-head">
        <h2>{props.title ?? props.label}</h2>
        {props.closeButton && (
          <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        )}
      </div>
      <div className="modal-body">{props.children}</div>
      {props.foot && <div className="modal-foot">{props.foot}</div>}
    </>
  );
  return (
    <div className={quick ? 'modal-back quick-back' : 'modal-back'} onClick={(event) => event.target === event.currentTarget && onClose()}>
      {props.onSubmit ? (
        <form {...panel} onSubmit={props.onSubmit}>
          {inside}
        </form>
      ) : (
        <div {...panel}>{inside}</div>
      )}
    </div>
  );
}

// The `busy` and `refusal` of a form that closes when `send` gives null, and shows the
// problem it gives otherwise.
export function useSubmit(send: () => Promise<string | null>, onDone: () => void) {
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const problem = await send();
    setBusy(false);
    if (problem === null) onDone();
    else setRefusal(problem);
  }

  return { busy, refusal, submit };
}

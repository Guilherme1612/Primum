import { oscKinds, oscStates, type OscReport } from '@primum/server/terminal-protocol';

export type OscEvent = { kind: 'probe' } | { kind: 'report'; report: OscReport } | { kind: 'title'; title: string };

// OSC 7501 rev 0.4.
export const probeReply = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';

// OSC 7501 caps a whole sequence at 4096 bytes; a longer one is not read.
const longestSequence = 4096;
const longestTitle = 256;

export function oscScanner(): (data: string) => OscEvent[] {
  let carry = '';
  return (data) => {
    const text = carry + data;
    carry = '';
    const events: OscEvent[] = [];
    let from = 0;
    for (;;) {
      const start = text.indexOf('\x1b]', from);
      if (start < 0) {
        if (text.endsWith('\x1b')) carry = '\x1b';
        return events;
      }
      const bel = text.indexOf('\x07', start + 2);
      const st = text.indexOf('\x1b\\', start + 2);
      const end = bel < 0 ? st : st < 0 ? bel : Math.min(bel, st);
      if (end < 0) {
        if (text.length - start <= longestSequence) carry = text.slice(start);
        return events;
      }
      from = end + (end === bel ? 1 : 2);
      if (from - start > longestSequence) continue;
      const event = readOsc(text.slice(start + 2, end));
      if (event) events.push(event);
    }
  };
}

function readOsc(body: string): OscEvent | undefined {
  const split = body.indexOf(';');
  if (split < 0) return undefined;
  const code = body.slice(0, split);
  const rest = body.slice(split + 1);
  if (code === '0' || code === '2') return { kind: 'title', title: rest.slice(0, longestTitle) };
  if (code !== '7501') return undefined;
  if (rest === '?') return { kind: 'probe' };
  const fields = new Map(
    rest.split(':').map((pair) => {
      const equals = pair.indexOf('=');
      return equals < 0 ? [pair, ''] : [pair.slice(0, equals), pair.slice(equals + 1)];
    }),
  );
  // An unknown state makes the whole report unknown; unknown keys do not.
  const state = oscStates.find((known) => known === fields.get('state'));
  if (state === undefined) return undefined;
  const kind = state === 'blocked' ? (oscKinds.find((known) => known === fields.get('kind')) ?? null) : null;
  return { kind: 'report', report: { state, kind } };
}

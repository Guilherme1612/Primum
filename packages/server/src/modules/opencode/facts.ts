import { homedir } from 'node:os';
import { join } from 'node:path';

// Every fact about OpenCode that the module leans on, in one place. They come from
// OpenCode's documents and source for 2.4, not from a run of OpenCode 2.4 itself; each
// one a live check corrects is changed here.

export const command = 'opencode';
export const versionArgs = ['--version'] as const;
export const minimumVersion = '2.4';
// OpenCode 2 is a new npm package, and `opencode upgrade` from 1.x stays on 1.x. The same
// command installs it.
export const updateCommand = 'npm install -g @opencode/cli';

// The TUI opens a session again with `--session <id>`; session ids start with `ses_`.
export const sessionPattern = /^ses_[A-Za-z0-9]{1,100}$/;
export const resumeArgs = (session: string) => ['--session', session];

// The global config folder: OPENCODE_CONFIG_DIR when set, else `opencode` under
// XDG_CONFIG_HOME, else `~/.config/opencode`, on Windows too. OpenCode reads the first of
// these files that exists; with none, Primum makes the first. `instructions` holds full
// file paths, and the shared server reads them when it starts.
export function configFolder(env: NodeJS.ProcessEnv): string {
  if (env['OPENCODE_CONFIG_DIR']) return env['OPENCODE_CONFIG_DIR'];
  return join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'opencode');
}
export const configFiles = ['opencode.jsonc', 'opencode.json', 'config.json'] as const;
export const restartCommand = 'opencode service restart';

// One shared server per user. It writes where it listens to `service.json` in its state
// folder: `opencode` under XDG_STATE_HOME, else `~/.local/state/opencode`, on Windows too.
export function serviceFile(env: NodeJS.ProcessEnv): string {
  return join(env['XDG_STATE_HOME'] || join(homedir(), '.local', 'state'), 'opencode', 'service.json');
}
// `url` is the server's base URL on the loopback address; `password`, when set, goes with
// the user name below as HTTP Basic auth.
export type Service = { url: string; password?: string };
export const serverUser = 'opencode';

// The routes of the shared server, below its base URL. The event stream is server-sent
// events, one JSON object per `data:` field: `{ type, properties }`, or that object as
// `payload` beside the `directory` of its session.
export const routes = {
  events: () => '/api/event',
  session: (session: string) => `/api/session/${encodeURIComponent(session)}`,
  pendingPermissions: () => '/api/permission/request',
  pendingForms: () => '/api/form',
  permissionReply: (session: string, request: string) =>
    `/api/session/${encodeURIComponent(session)}/permission/${encodeURIComponent(request)}/reply`,
  formReply: (session: string, form: string) => `/api/session/${encodeURIComponent(session)}/form/${encodeURIComponent(form)}/reply`,
  formReject: (session: string, form: string) => `/api/session/${encodeURIComponent(session)}/form/${encodeURIComponent(form)}/reject`,
};

// The id of a session, a permission request or a form: letters, digits, `_` and `-`.
export const idPattern = /^[A-Za-z0-9_-]{1,100}$/;

// The events the module reads, and where each keeps what it reads.
//   session.created, session.updated: properties.info { id, directory, parentID? }
//   session.status: properties { sessionID, status: { type: busy | idle | retry } }
//   session.idle, session.execution.succeeded, session.execution.interrupted: properties { sessionID }
//   session.error, session.execution.failed: properties { sessionID, error?: { name, data?: { message } } }
//   permission.asked: properties { id, sessionID, permission, patterns?: string[] }
//   permission.replied: properties { sessionID, requestID }
//   form.created: properties { id, sessionID, questions?: [{ header?, question, multiple?, options: [{ label, description? }] }] }
//   form.replied, form.cancelled: properties { sessionID, formID }
// The pending lists hold the same objects as permission.asked and form.created.
export const events = {
  sessionInfo: ['session.created', 'session.updated'],
  status: 'session.status',
  finished: ['session.idle', 'session.execution.succeeded', 'session.execution.interrupted'],
  failed: ['session.error', 'session.execution.failed'],
  permissionAsked: 'permission.asked',
  permissionReplied: 'permission.replied',
  formCreated: 'form.created',
  formEnded: ['form.replied', 'form.cancelled'],
} as const;

// The error OpenCode reports when the user stops a turn, which is no Stop on error.
export const abortedError = 'MessageAbortedError';

// The bodies of the replies: a permission takes `once` or `reject` (with an optional
// message); a form takes the chosen labels per question.
export const permissionReply = (allow: boolean, message?: string) => ({ reply: allow ? 'once' : 'reject', ...(message ? { message } : {}) });
export const formReply = (answers: string[][]) => ({ answers });

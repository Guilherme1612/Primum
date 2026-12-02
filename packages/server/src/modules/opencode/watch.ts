import { readFileSync } from 'node:fs';
import type { AgentWatch, Answer, HookReport } from '../../agent-module.ts';
import { clip } from '../../chat.ts';
import { fieldsOf, questionsOf, type Fields } from '../hook-kit.ts';
import {
  abortedError,
  events,
  formReply,
  idPattern,
  permissionReply,
  routes,
  serverUser,
  serviceFile,
  sessionPattern,
  type Service,
} from './facts.ts';

const pollMs = 1_000;
const requestTimeoutMs = 10_000;
const mostEventBytes = 4 * 1024 * 1024;

type Server = { base: URL; headers: Record<string, string> };
type Session = { threadId: number; child: boolean };
type SessionInfo = { folder: string; child: boolean };

// While a Thread of OpenCode runs, Primum follows the shared server's event stream: the
// turns of each Thread's session, its permission requests and forms, and its errors. An
// answer from a card goes back to the server. A session counts for the Thread whose Thread
// worktree holds its folder. A Thread that starts while the stream is open gets its own
// catch-up.
export function watchOpenCode(context: AgentWatch, env: NodeJS.ProcessEnv = process.env): void {
  // The session each running Thread keeps: the first one after its Agent starts.
  const kept = new Map<number, string>();
  let threads: number[] = [];
  let reader: EventReader | undefined;
  let failed = false;
  const timer = setInterval(() => {
    const now = context.threads();
    const joined = now.filter((threadId) => !threads.includes(threadId));
    threads = now;
    for (const threadId of kept.keys()) if (!now.includes(threadId)) kept.delete(threadId);
    if (reader) {
      if (now.length === 0) reader.close();
      else if (joined.length > 0) void reader.catchUp(joined);
      return;
    }
    if (now.length === 0) return;
    const server = readService(env);
    if (!server) return;
    reader = new EventReader(server, context, kept);
    void reader.follow().then((connected) => {
      if (!connected && !failed) context.log('failed');
      failed = !connected;
      reader = undefined;
    });
  }, pollMs);
  timer.unref();
}

function readService(env: NodeJS.ProcessEnv): Server | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(serviceFile(env), 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { url, password } = parsed as Partial<Record<keyof Service, unknown>>;
  if (typeof url !== 'string' || (password !== undefined && typeof password !== 'string')) return undefined;
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    return undefined;
  }
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.username || base.password) return undefined;
  const headers: Record<string, string> = password ? { authorization: `Basic ${Buffer.from(`${serverUser}:${password}`).toString('base64')}` } : {};
  return { base, headers };
}

async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (event: Fields) => Promise<void>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n');
    if (buffer.length > mostEventBytes) buffer = '';
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
        .join('\n');
      if (data === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      await onEvent(eventOf(parsed));
    }
  }
}

function eventOf(value: unknown): Fields {
  const object = fieldsOf(value);
  if (!('payload' in object)) return object;
  const directory = object['directory'];
  return { ...fieldsOf(object['payload']), ...(typeof directory === 'string' ? { directory } : {}) };
}

// One connection to the shared server.
class EventReader {
  private readonly sessions = new Map<string, SessionInfo>();
  private readonly connection = new AbortController();
  private readonly server: Server;
  private readonly context: AgentWatch;
  private readonly kept: Map<number, string>;

  constructor(server: Server, context: AgentWatch, kept: Map<number, string>) {
    this.server = server;
    this.context = context;
    this.kept = kept;
  }

  // Reads the event stream until it ends. False when it could not connect.
  async follow(): Promise<boolean> {
    let connected = false;
    try {
      const response = await fetch(new URL(routes.events(), this.server.base), {
        headers: { ...this.server.headers, accept: 'text/event-stream' },
        signal: this.connection.signal,
      });
      if (!response.ok || !response.body) return false;
      connected = true;
      this.context.log('connected');
      await this.catchUp(this.context.threads());
      await readEvents(response.body, (event) => this.read(event));
    } catch {
    } finally {
      this.close();
      if (connected) this.context.log('lost');
    }
    return connected;
  }

  close(): void {
    this.connection.abort();
  }

  // What the server holds now for these Threads: their old asks go, and every pending
  // permission request and form comes again.
  async catchUp(threadIds: readonly number[]): Promise<void> {
    const permissions = await this.get(routes.pendingPermissions());
    const forms = await this.get(routes.pendingForms());
    if (!Array.isArray(permissions) || !Array.isArray(forms)) return;
    const asks: { threadId: number; report: HookReport }[] = [];
    for (const item of permissions) {
      const found = await this.askOf(events.permissionAsked, fieldsOf(item));
      if (found) asks.push(found);
    }
    for (const item of forms) {
      const found = await this.askOf(events.formCreated, fieldsOf(item));
      if (found) asks.push(found);
    }
    for (const threadId of threadIds) this.context.report(threadId, { movedOn: true }, this.connection.signal);
    for (const { threadId, report } of asks) {
      if (threadIds.includes(threadId)) this.context.report(threadId, report, this.connection.signal);
    }
  }

  async read(event: Fields): Promise<void> {
    const type = event['type'];
    const properties = fieldsOf(event['properties']);
    const directory = typeof event['directory'] === 'string' ? event['directory'] : undefined;
    if (typeof type !== 'string') return;
    if ((events.sessionInfo as readonly string[]).includes(type)) {
      this.learn(fieldsOf(properties['info']));
      return;
    }
    if (type === events.permissionAsked || type === events.formCreated) {
      const found = await this.askOf(type, properties, directory);
      if (found) this.context.report(found.threadId, found.report, this.connection.signal);
      return;
    }
    const sessionId = idOf(properties['sessionID']);
    if (sessionId === undefined) return;
    const session = await this.sessionOf(sessionId, directory);
    if (!session) return;
    const { threadId } = session;
    if (type === events.permissionReplied) {
      const request = idOf(properties['requestID']);
      if (request !== undefined) this.context.report(threadId, { answered: request }, this.connection.signal);
      return;
    }
    if ((events.formEnded as readonly string[]).includes(type)) {
      const form = idOf(properties['formID']) ?? idOf(properties['id']);
      if (form !== undefined) this.context.report(threadId, { answered: form }, this.connection.signal);
      return;
    }
    if (session.child) return;
    if (type === events.status) {
      const status = fieldsOf(properties['status'])['type'];
      if (status === 'busy' || status === 'retry') {
        this.started(threadId, sessionId);
        this.context.report(threadId, { turn: 'working' }, this.connection.signal);
      } else if (status === 'idle') {
        this.context.report(threadId, { turn: 'finished' }, this.connection.signal);
      }
      return;
    }
    if ((events.finished as readonly string[]).includes(type)) {
      this.context.report(threadId, { turn: 'finished' }, this.connection.signal);
      return;
    }
    if ((events.failed as readonly string[]).includes(type)) {
      const error = fieldsOf(properties['error']);
      if (error['name'] === abortedError) return;
      const message = textOf(fieldsOf(error['data'])['message']) ?? textOf(error['message']) ?? '';
      this.context.report(threadId, { error: { reason: 'OpenCode stopped on an error.', text: message } }, this.connection.signal);
    }
  }

  private async askOf(type: string, properties: Fields, directory?: string): Promise<{ threadId: number; report: HookReport } | undefined> {
    const id = idOf(properties['id']);
    const sessionId = idOf(properties['sessionID']);
    if (id === undefined || sessionId === undefined) return undefined;
    const session = await this.sessionOf(sessionId, directory);
    if (!session) return undefined;
    if (type === events.permissionAsked) {
      const tool = textOf(properties['permission']) ?? '';
      const patterns = Array.isArray(properties['patterns']) ? properties['patterns'].filter((one) => typeof one === 'string') : [];
      const reply = (answer: Answer) =>
        this.post(routes.permissionReply(sessionId, id), permissionReply(answer.kind === 'allow', answer.kind === 'deny' ? answer.message : undefined));
      return { threadId: session.threadId, report: { ask: { card: { kind: 'approval', tool, detail: clip(patterns.join('\n')) }, id, reply, untimed: true } } };
    }
    const questions = questionsOf(properties['questions'], 'multiple');
    const card = { kind: 'question', questions } as const;
    if (questions.length === 0) return { threadId: session.threadId, report: { ask: { card, id } } };
    const reply = (answer: Answer) =>
      answer.kind === 'choose'
        ? this.post(routes.formReply(sessionId, id), formReply(answer.picks.map((picks, at) => picks.map((pick) => questions[at]?.options[pick]?.label ?? ''))))
        : this.post(routes.formReject(sessionId, id), {});
    return { threadId: session.threadId, report: { ask: { card, id, reply, untimed: true } } };
  }

  // A session's folder and parent never change, but its Thread can start or stop, so the
  // Thread is looked up each time.
  private learn(info: Fields): Session | undefined {
    const id = idOf(info['id']);
    const folder = info['directory'];
    if (id === undefined || typeof folder !== 'string') return undefined;
    const known = { folder, child: idOf(info['parentID']) !== undefined };
    this.sessions.set(id, known);
    return this.threadOf(id, known);
  }

  private threadOf(id: string, { folder, child }: SessionInfo): Session | undefined {
    const threadId = this.context.threadAt(folder);
    if (threadId === undefined) return undefined;
    if (!child) this.started(threadId, id);
    return { threadId, child };
  }

  private async sessionOf(id: string, directory: string | undefined): Promise<Session | undefined> {
    const known = this.sessions.get(id);
    if (known) return this.threadOf(id, known);
    const info = await this.get(routes.session(id));
    if (info !== undefined) return this.learn(fieldsOf(info));
    if (directory === undefined) return undefined;
    const threadId = this.context.threadAt(directory);
    return threadId === undefined ? undefined : { threadId, child: false };
  }

  private started(threadId: number, sessionId: string): void {
    if (this.kept.has(threadId) || !sessionPattern.test(sessionId)) return;
    this.kept.set(threadId, sessionId);
    this.context.sessionStarted(threadId, sessionId);
  }

  private async get(route: string): Promise<unknown> {
    try {
      const response = await fetch(new URL(route, this.server.base), {
        headers: this.server.headers,
        signal: AbortSignal.any([this.connection.signal, AbortSignal.timeout(requestTimeoutMs)]),
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  }

  // The card goes as soon as the answer is sent. When the server refuses it, the ask
  // still waits there, so the connection ends, and the next one's catch-up brings the
  // card back.
  private post(route: string, body: unknown): string {
    const refused = () => this.close();
    void fetch(new URL(route, this.server.base), {
      method: 'POST',
      headers: { ...this.server.headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    }).then((response) => {
      if (!response.ok) refused();
    }, refused);
    return '';
  }
}

// An id from the server, else undefined.
function idOf(value: unknown): string | undefined {
  return typeof value === 'string' && idPattern.test(value) ? value : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? clip(value) : undefined;
}

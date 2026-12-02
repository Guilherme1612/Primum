import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { parseCliRequest, type CliReply, type CliRequest } from './cli.ts';
import { bearerCheck, readJson, send } from './http-kit.ts';
import { parseHookCall, type HookCall } from './signals.ts';
import { threadTokenHeader } from './thread-token.ts';

export type Routes = {
  cli(request: CliRequest): Promise<CliReply>;
  // `primum hook <agent> <event>`: the reply is what the hook prints and its exit code.
  // `closed` aborts when the hook process goes away before the reply.
  hook(call: HookCall, closed: AbortSignal): Promise<CliReply>;
  events(response: ServerResponse): void;
  // The Terminal view of one Thread: its saved output, then the live output.
  terminalStream(threadId: number, response: ServerResponse): Promise<void>;
  // Keys and size from the Terminal view. They are not Commands and are not logged.
  // Each gives the HTTP status: 200, or 400, 404 or 409.
  terminalInput(threadId: number, body: unknown): Promise<number>;
  terminalResize(threadId: number, body: unknown): Promise<number>;
  chat(threadId: number, since: number): Promise<Answer>;
  slashCommands(threadId: number): Promise<Answer>;
  gitView(projectId: number, fetch: boolean): Promise<Answer>;
  pullRequest(threadId: number): Promise<Answer>;
};

export type Answer = { status: number; body: unknown };

const terminalPath = /^\/threads\/([1-9][0-9]{0,15})\/terminal(\/input|\/resize)?$/;
const chatPath = /^\/threads\/([1-9][0-9]{0,15})\/chat(?:\?since=(0|[1-9][0-9]{0,15}))?$/;
const commandsPath = /^\/threads\/([1-9][0-9]{0,15})\/commands$/;
const gitPath = /^\/projects\/([1-9][0-9]{0,15})\/git(\?fetch=1)?$/;
const pullRequestPath = /^\/threads\/([1-9][0-9]{0,15})\/pr$/;

export async function startHttp(token: string, routes: Routes): Promise<{ server: Server; port: number }> {
  const authorized = bearerCheck(token);

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'internal error' });
      else response.destroy();
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!authorized(request)) {
      request.resume();
      return send(response, 401, { error: 'unauthorized' });
    }
    if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true, pid: process.pid });
    if (request.method === 'GET' && request.url === '/events') return routes.events(response);
    if (request.method === 'POST' && request.url === '/cli') {
      const body = await readJson(request);
      if (body.tooLarge) return send(response, 413, { error: 'body too large' });
      const cliRequest = parseCliRequest(body.value, threadToken(request));
      if (!cliRequest) return send(response, 400, { error: 'expected {argv: string[], cwd: absolute path, by?: "user-cli" | "click"}' });
      return send(response, 200, await routes.cli(cliRequest));
    }
    if (request.method === 'POST' && request.url === '/hook') {
      const body = await readJson(request);
      if (body.tooLarge) return send(response, 413, { error: 'body too large' });
      const call = parseHookCall(body.value, threadToken(request));
      if (!call) return send(response, 400, { error: 'expected {agent, event, input: string}' });
      const closed = new AbortController();
      response.once('close', () => {
        if (!response.writableEnded) closed.abort();
      });
      const reply = await routes.hook(call, closed.signal);
      if (!closed.signal.aborted) send(response, 200, reply);
      return;
    }
    const terminal = terminalPath.exec(request.url ?? '');
    if (terminal) {
      const threadId = Number(terminal[1]);
      if (request.method === 'GET' && terminal[2] === undefined) return routes.terminalStream(threadId, response);
      if (request.method === 'POST' && terminal[2] !== undefined) {
        const body = await readJson(request);
        if (body.tooLarge) return send(response, 413, { error: 'body too large' });
        const route = terminal[2] === '/input' ? routes.terminalInput : routes.terminalResize;
        const status = await route(threadId, body.value);
        return send(response, status, status === 200 ? { ok: true } : { error: 'refused' });
      }
    }
    const chat = request.method === 'GET' ? chatPath.exec(request.url ?? '') : null;
    if (chat) {
      const answer = await routes.chat(Number(chat[1]), Number(chat[2] ?? 0));
      return send(response, answer.status, answer.body);
    }
    const commands = request.method === 'GET' ? commandsPath.exec(request.url ?? '') : null;
    if (commands) {
      const answer = await routes.slashCommands(Number(commands[1]));
      return send(response, answer.status, answer.body);
    }
    const git = request.method === 'GET' ? gitPath.exec(request.url ?? '') : null;
    if (git) {
      const answer = await routes.gitView(Number(git[1]), git[2] !== undefined);
      return send(response, answer.status, answer.body);
    }
    const pullRequest = request.method === 'GET' ? pullRequestPath.exec(request.url ?? '') : null;
    if (pullRequest) {
      const answer = await routes.pullRequest(Number(pullRequest[1]));
      return send(response, answer.status, answer.body);
    }
    request.resume();
    send(response, 404, { error: 'not found' });
  }

  function threadToken(request: IncomingMessage): string | undefined {
    const value = request.headers[threadTokenHeader];
    return typeof value === 'string' ? value : undefined;
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('The server has no TCP port.');
  return { server, port: address.port };
}

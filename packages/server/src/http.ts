import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { parseCliRequest, type CliReply, type CliRequest } from './cli.ts';
import type { FolderRef } from './files-view.ts';
import { bearerCheck, readJson, send } from './http-kit.ts';
import { scrub, type Log } from './log.ts';
import { parseHookCall, type HookCall } from './signals.ts';
import { terminalKinds, terminalRoute, type TerminalKind } from './terminal-protocol.ts';
import { threadTokenHeader } from './thread-token.ts';
import { primumVersion } from './version.ts';

export type Routes = {
  cli(request: CliRequest): Promise<CliReply>;
  // `primum hook <agent> <event>`: the reply is what the hook prints and its exit code.
  // `closed` aborts when the hook process goes away before the reply.
  hook(call: HookCall, closed: AbortSignal): Promise<CliReply>;
  events(response: ServerResponse): void;
  // The Terminal view or the Thread shell of one Thread: its saved output, then the live output.
  terminalStream(kind: TerminalKind, threadId: number, response: ServerResponse): Promise<void>;
  // Keys and size from the Terminal view. They are not Commands and are not logged.
  // Each gives the HTTP status: 200, or 400, 404 or 409.
  terminalInput(kind: TerminalKind, threadId: number, body: unknown): Promise<number>;
  terminalResize(kind: TerminalKind, threadId: number, body: unknown): Promise<number>;
  // The command table for the command palette.
  commandList(): Answer;
  chat(threadId: number, since: number): Promise<Answer>;
  slashCommands(threadId: number): Promise<Answer>;
  gitView(projectId: number, fetch: boolean): Promise<Answer>;
  pullRequest(threadId: number): Promise<Answer>;
  // The Files page: reads, and a save that is not a Command.
  files(where: FolderRef): Promise<Answer>;
  readFile(where: FolderRef, path: string | null): Promise<Answer>;
  saveFile(where: FolderRef, body: unknown): Promise<Answer>;
  diff(threadId: number): Promise<Answer>;
  // The window's Diagnostics bundle: it names the folder.
  diagnostics(body: unknown): Promise<Answer>;
};

export type Answer = { status: number; body: unknown };

// A saved file is at most 1 MB, and JSON can write each byte as six letters.
const fileBodyLimit = 8 * 1024 * 1024;

const terminalPath = /^(\/threads\/([1-9][0-9]{0,15})\/[a-z]+)(\/input|\/resize)?$/;
const chatPath = /^\/threads\/([1-9][0-9]{0,15})\/chat(?:\?since=(0|[1-9][0-9]{0,15}))?$/;
const commandsPath = /^\/threads\/([1-9][0-9]{0,15})\/commands$/;
const gitPath = /^\/projects\/([1-9][0-9]{0,15})\/git(\?fetch=1)?$/;
const pullRequestPath = /^\/threads\/([1-9][0-9]{0,15})\/pr$/;
const folderPath = /^\/(threads|projects)\/([1-9][0-9]{0,15})\/(files|file)(?:\?(path=[^&#]*))?$/;
const diffPath = /^\/threads\/([1-9][0-9]{0,15})\/diff$/;

export async function startHttp(token: string, log: Log, routes: Routes): Promise<{ server: Server; port: number }> {
  const authorized = bearerCheck(token);

  const server = createServer((request, response) => {
    const started = performance.now();
    response.once('finish', () => {
      const path = scrub((request.url ?? '').split('?')[0] ?? '', 200);
      log.write({ event: 'http', method: scrub(request.method ?? '', 20), path, status: response.statusCode, ms: Math.round(performance.now() - started) });
    });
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
    if (request.method === 'GET' && request.url === '/health') return send(response, 200, { ok: true, pid: process.pid, version: primumVersion() ?? null });
    if (request.method === 'GET' && request.url === '/events') return routes.events(response);
    if (request.method === 'GET' && request.url === '/commands') return reply(response, routes.commandList());
    if (request.method === 'POST' && request.url === '/diagnostics') {
      const body = await readJson(request);
      if (body.tooLarge) return send(response, 413, { error: 'body too large' });
      return reply(response, await routes.diagnostics(body.value));
    }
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
    const kind = terminal ? terminalKinds.find((one) => terminalRoute(Number(terminal[2]), one) === terminal[1]) : undefined;
    if (terminal && kind) {
      const threadId = Number(terminal[2]);
      if (request.method === 'GET' && terminal[3] === undefined) return routes.terminalStream(kind, threadId, response);
      if (request.method === 'POST' && terminal[3] !== undefined) {
        const body = await readJson(request);
        if (body.tooLarge) return send(response, 413, { error: 'body too large' });
        const route = terminal[3] === '/input' ? routes.terminalInput : routes.terminalResize;
        const status = await route(kind, threadId, body.value);
        return send(response, status, status === 200 ? { ok: true } : { error: 'refused' });
      }
    }
    const chat = request.method === 'GET' ? chatPath.exec(request.url ?? '') : null;
    if (chat) return reply(response, await routes.chat(Number(chat[1]), Number(chat[2] ?? 0)));
    const commands = request.method === 'GET' ? commandsPath.exec(request.url ?? '') : null;
    if (commands) return reply(response, await routes.slashCommands(Number(commands[1])));
    const git = request.method === 'GET' ? gitPath.exec(request.url ?? '') : null;
    if (git) return reply(response, await routes.gitView(Number(git[1]), git[2] !== undefined));
    const pullRequest = request.method === 'GET' ? pullRequestPath.exec(request.url ?? '') : null;
    if (pullRequest) return reply(response, await routes.pullRequest(Number(pullRequest[1])));
    const folder = folderPath.exec(request.url ?? '');
    if (folder) {
      const where: FolderRef = { kind: folder[1] === 'threads' ? 'thread' : 'project', id: Number(folder[2]) };
      const query = folder[4];
      if (request.method === 'GET' && folder[3] === 'files' && query === undefined) return reply(response, await routes.files(where));
      if (request.method === 'GET' && folder[3] === 'file') return reply(response, await routes.readFile(where, new URLSearchParams(query ?? '').get('path')));
      if (request.method === 'POST' && folder[3] === 'file' && query === undefined) {
        const body = await readJson(request, fileBodyLimit);
        if (body.tooLarge) return send(response, 413, { error: 'body too large' });
        return reply(response, await routes.saveFile(where, body.value));
      }
    }
    const diff = request.method === 'GET' ? diffPath.exec(request.url ?? '') : null;
    if (diff) return reply(response, await routes.diff(Number(diff[1])));
    request.resume();
    send(response, 404, { error: 'not found' });
  }

  function reply(response: ServerResponse, answer: Answer): void {
    send(response, answer.status, answer.body);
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

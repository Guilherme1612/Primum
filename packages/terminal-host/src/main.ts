import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { primumHome } from '@primum/server/home';
import { bearerCheck, readJson, send, sseEvent, startEventStream } from '@primum/server/http-kit';
import { openLog } from '@primum/server/log';
import { logProcess } from '@primum/server/process-watch';
import { claimRunFile, readRunFile, removeRunFileIfOurs, writeRunFile } from '@primum/server/run-file';
import {
  isTerminalId, parseTerminalInput, parseTerminalSize, parseTerminalSpec, protocolVersion,
} from '@primum/server/terminal-protocol';
import { openTerminals, type TerminalEvent } from './terminals.ts';

const runFileName = 'terminal-host.json';
const slowClientBytes = 16 * 1024 * 1024;
const keepAliveMs = 15_000;

const home = primumHome();
mkdirSync(home, { recursive: true });

if (!claimRunFile(home, runFileName)) {
  const running = readRunFile(home, runFileName);
  process.stderr.write(running ? `The terminal host is already running (pid ${running.pid}).\n` : 'The terminal host is already running.\n');
  process.exit(1);
}

const log = openLog(home, 'terminal-host');
logProcess(log);
const terminals = openTerminals(home, log);
const token = randomBytes(32).toString('hex');
const authorized = bearerCheck(token);
const terminalPath = /^\/terminals\/([^/]+)(\/stream|\/input|\/resize|\/stop)?$/;

const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    if (response.headersSent) return response.destroy();
    send(response, 500, { error: error instanceof Error ? error.message : 'internal error' });
  });
});

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!authorized(request)) {
    request.resume();
    return send(response, 401, { error: 'unauthorized' });
  }
  const { method, url = '' } = request;
  if (method === 'GET' && url === '/health') return send(response, 200, { ok: true, pid: process.pid, protocol: protocolVersion });
  if (method === 'GET' && url === '/terminals') return send(response, 200, terminals.list());
  if (method === 'GET' && url === '/signals') return signals(response);

  const match = terminalPath.exec(url);
  const id = match?.[1];
  if (!match || id === undefined || !isTerminalId(id)) {
    request.resume();
    return send(response, 404, { error: 'not found' });
  }
  const action = match[2];

  if (method === 'GET' && action === undefined) {
    const state = terminals.state(id);
    return state ? send(response, 200, state) : send(response, 404, { error: 'not found' });
  }
  if (method === 'GET' && action === '/stream') return stream(id, response);
  if (method === 'DELETE' && action === undefined) {
    request.resume();
    await terminals.forget(id);
    return send(response, 200, { ok: true });
  }
  if (method === 'POST' && action === '/stop') {
    request.resume();
    const state = await terminals.stop(id);
    return state ? send(response, 200, state) : send(response, 404, { error: 'not found' });
  }

  const body = await readJson(request);
  if (body.tooLarge) return send(response, 413, { error: 'body too large' });
  if (method === 'PUT' && action === undefined) {
    const spec = parseTerminalSpec(body.value);
    if (!spec) return send(response, 400, { error: 'expected a terminal spec' });
    const started = terminals.start(id, spec);
    return started === 'running' ? send(response, 409, { error: 'running' }) : send(response, 200, started);
  }
  if (method === 'POST' && action === '/input') {
    const data = parseTerminalInput(body.value);
    if (data === undefined) return send(response, 400, { error: 'expected {data}' });
    return terminals.input(id, data) ? send(response, 200, { ok: true }) : send(response, 409, { error: 'not running' });
  }
  if (method === 'POST' && action === '/resize') {
    const size = parseTerminalSize(body.value);
    if (!size) return send(response, 400, { error: 'expected {cols, rows}' });
    return terminals.resize(id, size) ? send(response, 200, { ok: true }) : send(response, 409, { error: 'not running' });
  }
  send(response, 404, { error: 'not found' });
}

function stream(id: string, response: ServerResponse): void {
  let started = false;
  const write = (event: TerminalEvent) => {
    if (!started) {
      startEventStream(response);
      started = true;
    }
    if (event.kind === 'output') response.write(sseEvent('output', JSON.stringify(event.data)));
    else if (event.kind === 'exit') response.write(sseEvent('exit', JSON.stringify({ exitCode: event.exitCode })));
    else response.write(sseEvent('start', '{}'));
    if (response.writableLength > slowClientBytes) response.destroy();
  };
  const unfollow = terminals.follow(id, write);
  if (!unfollow) return send(response, 404, { error: 'not found' });
  const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), keepAliveMs);
  response.on('close', () => {
    clearInterval(keepAlive);
    unfollow();
  });
}

function signals(response: ServerResponse): void {
  startEventStream(response);
  const unfollow = terminals.followSignals((signal) => response.write(sseEvent('signal', JSON.stringify(signal))));
  const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), keepAliveMs);
  response.on('close', () => {
    clearInterval(keepAlive);
    unfollow();
  });
}

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('The terminal host has no TCP port.');
writeRunFile(home, { version: 1, pid: process.pid, port: address.port, token, startedAt: new Date().toISOString() }, runFileName);
log.write({ event: 'terminal-host-start', pid: process.pid, port: address.port });

function stop(): void {
  server.close();
  server.closeAllConnections();
  removeRunFileIfOurs(home, token, runFileName);
  log.write({ event: 'terminal-host-stop', pid: process.pid });
  process.exit(0);
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

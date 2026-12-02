import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { installLauncher, prependPath } from '../fake-git-host.ts';
import type { Sandbox } from '../../../test/harness.ts';

type Json = Record<string, unknown>;

export type FakeOpenCode = {
  bin: string;
  setVersion(text: string): void;
};

// The fake `opencode` program first on the sandbox PATH, and the folders that keep the
// tests off this machine's own OpenCode config and shared server.
export function installFakeOpenCode(sandbox: Sandbox): FakeOpenCode & { configFolder: string; stateFolder: string } {
  const folder = join(sandbox.repos, 'fake-opencode');
  const bin = join(folder, 'bin');
  installLauncher(join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode'), join(import.meta.dirname, 'fake-opencode.ts'), bin);
  prependPath(sandbox, bin);
  const configFolder = join(folder, 'config');
  const stateFolder = join(folder, 'state');
  sandbox.env['OPENCODE_CONFIG_DIR'] = configFolder;
  sandbox.env['XDG_STATE_HOME'] = stateFolder;
  const fake = {
    bin,
    configFolder,
    stateFolder,
    setVersion: (text: string) => writeFileSync(join(bin, 'version.txt'), text),
  };
  fake.setVersion('2.4.0\n');
  return fake;
}

export type Reply = { path: string; body: unknown; authorized: boolean };

export type FakeSharedServer = {
  password: string;
  sessions: Map<string, Json>;
  pending: { permissions: Json[]; forms: Json[] };
  replies: Reply[];
  // How many of the next replies the server refuses, with no record of them.
  refuse: number;
  // Resolves when the next event stream is open.
  connected(): Promise<void>;
  send(type: string, properties: Json): void;
  waitForReply(count: number): Promise<Reply[]>;
  close(): Promise<void>;
};

// A stand-in for OpenCode's shared server: it writes `service.json` into the state folder
// and asks for HTTP Basic auth on every request.
export async function startFakeSharedServer(stateFolder: string): Promise<FakeSharedServer> {
  const password = 'fake-shared-server-password';
  const expected = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const streams = new Set<ServerResponse>();
  const waiting: (() => void)[] = [];
  const fake: FakeSharedServer = {
    password,
    sessions: new Map(),
    pending: { permissions: [], forms: [] },
    replies: [],
    refuse: 0,
    connected: () => new Promise((resolve) => waiting.push(resolve)),
    send(type, properties) {
      for (const stream of streams) stream.write(`data: ${JSON.stringify({ type, properties })}\n\n`);
    },
    async waitForReply(count) {
      const deadline = Date.now() + 10_000;
      while (fake.replies.length < count) {
        if (Date.now() > deadline) throw new Error(`The fake shared server got ${fake.replies.length} replies, not ${count}.`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return fake.replies;
    },
    close: () =>
      new Promise((resolve) => {
        for (const stream of streams) stream.end();
        server.close(() => resolve());
      }),
  };

  const server = createServer((request, response) => {
    const authorized = request.headers.authorization === expected;
    const path = request.url ?? '';
    if (request.method === 'POST') {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        if (fake.refuse > 0) {
          fake.refuse -= 1;
          return void response.writeHead(500).end();
        }
        fake.replies.push({ path, body: JSON.parse(body || 'null'), authorized });
        response.writeHead(authorized ? 204 : 401).end();
      });
      return;
    }
    if (!authorized) return void response.writeHead(401).end();
    if (path === '/api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': open\n\n');
      streams.add(response);
      response.on('close', () => streams.delete(response));
      for (const resolve of waiting.splice(0)) resolve();
      return;
    }
    const json = (value: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (path === '/api/permission/request') return json(fake.pending.permissions);
    if (path === '/api/form') return json(fake.pending.forms);
    const session = /^\/api\/session\/([^/]+)$/.exec(path)?.[1];
    const info = session === undefined ? undefined : fake.sessions.get(decodeURIComponent(session));
    if (info) return json(info);
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  mkdirSync(join(stateFolder, 'opencode'), { recursive: true });
  writeFileSync(join(stateFolder, 'opencode', 'service.json'), JSON.stringify({ id: 'fake', version: '2.4.0', url: `http://127.0.0.1:${port}`, pid: process.pid, password }));
  return fake;
}

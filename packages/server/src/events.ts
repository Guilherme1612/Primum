import type { ServerResponse } from 'node:http';
import type { Snapshot } from './snapshot.ts';

// `GET /events`: a Server-Sent Events stream. Each client gets the snapshot when it
// connects, and again after each change, whoever made it.
export type Events = {
  attach(response: ServerResponse): void;
  publish(): void;
};

// A client's fetch gives up on a body that stays silent for 300 s.
const keepAliveMs = 15_000;

// `attached` runs after a client got its first snapshot.
export function openEvents(read: () => Snapshot, attached: () => void = () => {}): Events {
  const clients = new Set<ServerResponse>();
  let published = JSON.stringify(read());

  setInterval(() => {
    for (const client of clients) client.write(': keep-alive\n\n');
  }, keepAliveMs).unref();

  return {
    attach(response) {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      clients.add(response);
      response.on('close', () => clients.delete(response));
      response.write(event(JSON.stringify(read())));
      attached();
    },
    publish() {
      const data = JSON.stringify(read());
      if (data === published) return;
      published = data;
      for (const client of clients) client.write(event(data));
    },
  };
}

function event(data: string): string {
  return `data: ${data}\n\n`;
}

import { createHash } from 'node:crypto';

// A release as the fake git host CLI keeps it. `assets`: each file of the release with its text.
export type FakeRelease = { tag: string; body: string; assets: { name: string; content: string }[] };

// What the fake installer reads from the installer file: the server version it starts, and
// what it starts: that server, nothing, or a stand-in for that server that is slow to start.
export type FakeInstaller = { version: string; starts: 'server' | 'nothing' | 'slow-server' };

// A release as Primum publishes it for Windows. `protocol`: the terminal host protocol line of
// its notes. `sha512`: the hash its list gives, in place of the right one. `url`: the
// installer name its list gives.
export function fakeRelease(version: string, options: { protocol?: number; starts?: FakeInstaller['starts']; sha512?: string; url?: string } = {}): FakeRelease {
  const content = JSON.stringify({ version, starts: options.starts ?? 'server' } satisfies FakeInstaller);
  const url = options.url ?? `Primum-Setup-${version}.exe`;
  const sha512 = options.sha512 ?? createHash('sha512').update(content).digest('base64');
  const listed = [`version: ${version}`, 'files:', `  - url: ${url}`, `    sha512: ${sha512}`, `    size: ${content.length}`, `path: ${url}`, `sha512: ${sha512}`, "releaseDate: '2026-12-01T10:00:00.000Z'", ''];
  return {
    tag: `v${version}`,
    body: options.protocol === undefined ? 'What changed.' : `What changed.\n\nterminal-host-protocol: ${options.protocol}`,
    assets: [{ name: 'latest.yml', content: listed.join('\n') }, { name: url, content }],
  };
}

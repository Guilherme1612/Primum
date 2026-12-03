import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { insidePath } from './files.ts';
import { hostRun } from './git-host.ts';
import { HostFailure, type GitHostModule, type HostRun } from './git-host-module.ts';
import { Stop, refuse, type Deps, type Outcome, type Parsed } from './outcome.ts';
import { outsideInstall, programs } from './programs.ts';
import { storeCopyPath, storeLayout } from './store.ts';
import { testing, testKnob, testMs } from './test-knobs.ts';
import { stopAll } from './thread.ts';
import type { UpdateOffer } from './update-view.ts';
import { isNewer, parseVersion, primumVersion, type Version } from './version.ts';

// A release as the git host gives it, before Primum checks any of it.
export type HostRelease = { tag: string; notes: string; assets: string[] };

// Where Primum finds its own releases; a git host module gives it.
export type ReleaseSource = {
  // The newest published release, or the release with `tag`. Throws when the CLI is
  // missing, signed out or offline, or there is no such release.
  read(run: HostRun, tag: string | null): Promise<HostRelease>;
  // Puts the file `name` of the release in `folder`, over a file of that name.
  download(run: HostRun, tag: string, name: string, folder: string): Promise<void>;
  // Whether the signed-in account can read the release repo, for the Tool check. `note` and
  // `hint` are plain words; the hint says how to get access. It throws only when the CLI fails
  // in a way it does not know.
  access(run: HostRun): Promise<{ ok: true; note: string } | { ok: false; hint: string }>;
};

export type ReleaseHost = { module: GitHostModule; source: ReleaseSource };

// `protocol`: the terminal host protocol version the release speaks; null when its notes
// do not say.
export type Release = { tag: string; version: Version; protocol: number | null; assets: readonly string[] };

// What the update watcher reads from `updates/pending.json`. `installer` and `previous` are
// full paths of checked installers; `previous` is the one of the running version.
export type Pending = { from: Version; to: Version; installer: string; previous: string; serverPid: number; layout: number };

export type Updates = {
  offer(): UpdateOffer | null;
  install(params: UpdateInstallParams, agents: Agents): Promise<Outcome>;
};

type Agents = { busy(): boolean; stopAll(): Promise<unknown> };

// `idle`: with a protocol change, wait until no Agent works. `stop-agents`: stop them now.
export type UpdateInstallParams = { when: 'now' | 'idle' | 'stop-agents' };

type ReleaseFiles = { yml: string; suffix: string };
type Installer = ReleaseFiles & { args: readonly string[] };

// Per OS: the file a release lists its packages in, with their hashes, and the ending of a
// package. The release workflow uploads these; scripts/prove-package.ts checks them.
export const releaseFiles: { win32: ReleaseFiles } & Partial<Record<NodeJS.Platform, ReleaseFiles>> = {
  win32: { yml: 'latest.yml', suffix: '.exe' },
  darwin: { yml: 'latest-mac.yml', suffix: '.zip' },
  linux: { yml: 'latest-linux.yml', suffix: '.AppImage' },
};

// Per OS: how the installer runs with no window and starts Primum when it is done.
const installers: Partial<Record<NodeJS.Platform, Installer>> = {
  win32: { ...releaseFiles.win32, args: ['--updated', '/S', '--force-run'] },
};

const checkEveryMs = 5 * 60_000;
const downloadTimeoutMs = 10 * 60_000;
const holdCheckMs = 1_000;
// The window reads the `installing` step before this server ends.
const quitDelayMs = 500;
const protocolLine = /^terminal-host-protocol: ([1-9]\d{0,5})$/m;
// A name from a release becomes a file name and a pattern for the download: no path part,
// no wildcard.
const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const sha512Text = /^[A-Za-z0-9+/]{86}==$/;
const ymlMostBytes = 64 * 1024;
export const pendingFile = 'pending.json';

export function updatesFolder(home: string): string {
  return join(home, 'updates');
}

// A test sets the interval with the UPDATE_MS knob; a test server without it never asks.
function updateEveryMs(): number | undefined {
  if (!testing()) return checkEveryMs;
  const every = testMs('UPDATE_MS', 0);
  return every > 0 ? every : undefined;
}

export function installerRun(file: string): { program: string; args: string[] } | undefined {
  const installer = installers[process.platform];
  if (!installer) return undefined;
  // A test runs this program in place of each installer, with the installer as its first argument.
  const test = testKnob('INSTALLER');
  return test === undefined ? { program: file, args: [...installer.args] } : { program: test, args: [file, ...installer.args] };
}

export function openUpdates(
  deps: Pick<Deps, 'home' | 'log' | 'host'>,
  { module, source }: ReleaseHost,
  hooks: { changed(): void; quit(): void },
): Updates {
  const running = primumVersion();
  const folder = updatesFolder(deps.home);
  let offer: UpdateOffer | null = null;
  let release: Release | undefined;
  let checking = false;
  let hold: NodeJS.Timeout | undefined;

  const set = (next: UpdateOffer | null) => {
    offer = next;
    hooks.changed();
  };

  async function readRelease(tag: string | null): Promise<Release | null> {
    try {
      return toRelease(await source.read(hostRun(deps, module, deps.home), tag));
    } catch {
      return null;
    }
  }

  async function stopsAgents(found: Release): Promise<boolean> {
    const hostProtocol = await deps.host.protocol();
    return hostProtocol !== undefined && found.protocol !== hostProtocol;
  }

  // No CLI, no login or no network gives no news, never an error.
  async function check(): Promise<void> {
    if (running === undefined || checking) return;
    checking = true;
    try {
      const found = await readRelease(null);
      if (found === null || (offer !== null && offer.step !== 'ready')) return;
      if (!isNewer(found.version, running)) {
        release = undefined;
        if (offer !== null) set(null);
        return;
      }
      const stops = await stopsAgents(found);
      if (offer?.version !== found.version) deps.log.write({ event: 'update', step: 'found', version: found.version });
      release = found;
      if (offer?.version !== found.version || offer.stopsAgents !== stops) set({ version: found.version, stopsAgents: stops, step: 'ready', problem: null });
    } finally {
      checking = false;
    }
  }

  // The installer of `wanted`, checked against the hash its release lists; it downloads only
  // what is missing or does not match.
  async function fetchInstaller(wanted: Release): Promise<string> {
    const installer = installers[process.platform];
    if (!installer) refuse(`Primum updates itself on Windows only for now. Download Primum ${wanted.version} from its release page.`);
    const into = join(folder, wanted.version);
    mkdirSync(into, { recursive: true });
    const root = realpathSync.native(into);
    const run = hostRun(deps, module, root, downloadTimeoutMs);
    const download = async (name: string) => {
      if (!wanted.assets.includes(name)) refuse(`The release ${wanted.tag} has no file ${name}.`);
      await source.download(run, wanted.tag, name, root);
      return guarded(root, name);
    };
    const listed = parseLatest(readSmall(await download(installer.yml)));
    if (listed === undefined) refuse(`Primum could not read ${installer.yml} of the release ${wanted.tag}.`);
    if (listed.version !== wanted.version) refuse(`${installer.yml} of the release ${wanted.tag} is for version ${listed.version}.`);
    const file = listed.files.find(({ url }) => url.endsWith(installer.suffix));
    if (file === undefined) refuse(`${installer.yml} of the release ${wanted.tag} lists no ${installer.suffix} installer.`);
    const kept = insidePath(root, file.url);
    if (kept.ok && (await sha512Of(kept.params.real)) === file.sha512) return kept.params.real;
    const path = await download(file.url);
    if ((await sha512Of(path)) !== file.sha512) {
      rmSync(path, { force: true });
      refuse(`The installer ${file.url} did not match its SHA-512 hash, so Primum deleted it and did not install. Try again later.`);
    }
    return path;
  }

  // The installer of the running version, to go back to when the new one does not start.
  async function previousInstaller(own: Version, wanted: Release): Promise<string> {
    const found = await readRelease(`v${own}`);
    const installer = found?.version === own ? await fetchInstaller(found).catch(() => null) : null;
    if (installer === null) {
      refuse(`Primum could not get the installer of its own version ${own}, which it needs to go back if Primum ${wanted.version} does not start, so it did not install. Try again later.`);
    }
    return installer;
  }

  async function begin(pending: Pending, stops: boolean, agents: Agents): Promise<string> {
    if (stops) {
      await agents.stopAll();
      await deps.host.quit();
    }
    rmSync(storeCopyPath(deps.home, pending.layout), { force: true });
    writeFileSync(join(folder, pendingFile), JSON.stringify(pending));
    const { program, entry } = await outsideInstall(deps.home, programs.updateWatcher);
    spawn(program, [entry], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env }).unref();
    set({ version: pending.to, stopsAgents: stops, step: 'installing', problem: null });
    setTimeout(hooks.quit, quitDelayMs);
    return `Installing Primum ${pending.to}. Primum starts again when it is done.`;
  }

  function failed(error: unknown, version: string, stops: boolean): Outcome {
    const outcome: Outcome =
      error instanceof Stop ? error.outcome
      : error instanceof HostFailure ? { result: 'failed', message: error.message }
      : { result: 'failed', message: `The update failed: ${error instanceof Error ? error.message : String(error)}` };
    set({ version, stopsAgents: stops, step: 'ready', problem: 'message' in outcome ? outcome.message : null });
    return outcome;
  }

  const every = updateEveryMs();
  if (every !== undefined) {
    void check();
    setInterval(() => void check(), every).unref();
  }

  return {
    offer: () => offer,
    async install({ when }, agents) {
      if (running === undefined) refuse('Primum does not know its own version, so it does not update.');
      const wanted = release;
      if (wanted === undefined || offer === null) refuse('There is no newer release of Primum.');
      if (offer.step === 'downloading' || offer.step === 'installing') refuse(`Primum ${offer.version} is already on its way.`);
      clearInterval(hold);
      const stops = await stopsAgents(wanted);
      if (stops && when === 'now') {
        set({ ...offer, stopsAgents: true, step: 'ready', problem: null });
        refuse('This update stops all agents. Run it again with --when-idle to wait until no Agent works, or with --stop-agents.');
      }
      set({ version: wanted.version, stopsAgents: stops, step: 'downloading', problem: null });
      try {
        const [installer, previous] = await Promise.allSettled([fetchInstaller(wanted), previousInstaller(running, wanted)]);
        if (installer.status === 'rejected') throw installer.reason;
        if (previous.status === 'rejected') throw previous.reason;
        const pending: Pending = { from: running, to: wanted.version, installer: installer.value, previous: previous.value, serverPid: process.pid, layout: storeLayout };
        if (!stops || when !== 'idle' || !agents.busy()) return { result: 'ok', text: await begin(pending, stops, agents) };
        set({ version: wanted.version, stopsAgents: stops, step: 'held', problem: null });
        deps.log.write({ event: 'update', step: 'held-back', version: wanted.version });
        hold = setInterval(() => {
          if (offer?.step !== 'held' || agents.busy()) return;
          clearInterval(hold);
          begin(pending, stops, agents).catch((error: unknown) => failed(error, wanted.version, stops));
        }, holdCheckMs);
        return { result: 'ok', text: `Primum ${wanted.version} waits until no Agent works, then stops them and installs.` };
      } catch (error) {
        return failed(error, wanted.version, stops);
      }
    },
  };
}

export function parseUpdateInstall(args: readonly string[]): Parsed<UpdateInstallParams> {
  if (args.length === 0) return { ok: true, params: { when: 'now' } };
  if (args.length === 1 && args[0] === '--when-idle') return { ok: true, params: { when: 'idle' } };
  if (args.length === 1 && args[0] === '--stop-agents') return { ok: true, params: { when: 'stop-agents' } };
  return { ok: false, problem: 'Give --when-idle or --stop-agents at most.' };
}

export function updateInstall(params: UpdateInstallParams, deps: Deps): Promise<Outcome> {
  const busy = () => deps.store.listThreads().some((thread) => thread.state === 'running' && (thread.status === 'working' || thread.status === 'needs-me'));
  return deps.updates.install(params, { busy, stopAll: () => stopAll({}, deps) });
}

// The tag must be `v<version>`; anything else is not a Primum release.
export function toRelease({ tag, notes, assets }: HostRelease): Release | null {
  const version = parseVersion(tag.slice(1));
  if (!tag.startsWith('v') || version === undefined) return null;
  const protocol = protocolLine.exec(notes)?.[1];
  return { tag, version, protocol: protocol === undefined ? null : Number(protocol), assets: assets.filter((name) => fileName.test(name)) };
}

type Latest = { version: string; files: { url: string; sha512: string }[] };

// The few keys Primum needs of the file the release lists its installers in:
// `version`, and `url` and `sha512` of each item under `files`.
export function parseLatest(text: string): Latest | undefined {
  let version: string | undefined;
  let inFiles = false;
  const files: { url?: string; sha512?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const pair = /^( *)(- )?([A-Za-z0-9]+):(?: (.*))?$/.exec(line);
    if (!pair) continue;
    const [, indent = '', dash, key = '', raw = ''] = pair;
    const value = raw.trim().replace(/^'(.*)'$|^"(.*)"$/, '$1$2');
    if (indent === '' && dash === undefined) {
      inFiles = key === 'files';
      if (key === 'version') version = value;
      continue;
    }
    if (!inFiles) continue;
    if (dash !== undefined) files.push({});
    const item = files.at(-1);
    if (item && (key === 'url' || key === 'sha512')) item[key] = value;
  }
  if (version === undefined) return undefined;
  return {
    version,
    files: files.flatMap(({ url, sha512 }) => (url !== undefined && fileName.test(url) && sha512 !== undefined && sha512Text.test(sha512) ? [{ url, sha512 }] : [])),
  };
}

function guarded(root: string, name: string): string {
  const inside = insidePath(root, name);
  if (!inside.ok) refuse(`Primum did not keep the release file ${name}: ${inside.problem}`);
  return inside.params.real;
}

function readSmall(path: string): string {
  if (statSync(path).size > ymlMostBytes) refuse('The release lists its installers in a file too large to be one.');
  return readFileSync(path, 'utf8');
}

export function sha512Of(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')))
      .on('error', reject);
  });
}

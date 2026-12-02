import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { primumVersion } from './version.ts';

// Primum's own programs run from the source tree in development and tests. A packaged app
// carries them as bundles in one folder of its resources, and the window names that folder
// in PRIMUM_BUNDLE, as a bundle cannot find the source tree from where it is.
const exe = process.platform === 'win32' ? '.exe' : '';
export const bundled = { server: 'server.mjs', terminalHost: 'terminal-host.mjs', updateWatcher: 'update-watch.mjs', primum: `primum${exe}` } as const;
export const bundleVariable = 'PRIMUM_BUNDLE';

const bundle = process.env[bundleVariable] || undefined;
const packages = join(import.meta.dirname, '..', '..');

export const programs: Record<Exclude<keyof typeof bundled, 'server'>, string> =
  bundle === undefined
    ? {
        terminalHost: join(packages, 'terminal-host', 'src', 'main.ts'),
        updateWatcher: join(packages, 'server', 'src', 'update-watch.ts'),
        primum: join(packages, '..', 'cli', 'target', 'debug', bundled.primum),
      }
    : { terminalHost: join(bundle, bundled.terminalHost), updateWatcher: join(bundle, bundled.updateWatcher), primum: join(bundle, bundled.primum) };

const runtimeExe = `primum-runtime${exe}`;
let copying: Promise<string> | undefined;

// How to start the terminal host or the update watcher, which outlive an install. The Windows
// installer ends every process that runs from the install folder and cannot replace a file in
// use, so a packaged app there runs them from a copy of the runtime under the home.
export async function outsideInstall(home: string, entry: string): Promise<{ program: string; entry: string }> {
  if (bundle === undefined || process.platform !== 'win32') return { program: process.execPath, entry };
  copying ??= runtimeCopy(home, bundle).catch((error: unknown) => {
    copying = undefined;
    throw error;
  });
  const folder = await copying;
  return { program: join(folder, runtimeExe), entry: join(folder, 'bundle', basename(entry)) };
}

// One copy per version: every file beside the running program, under another name so no
// installer takes it for Primum, and the bundle. It is made in a side folder and renamed into
// place, so a copy that exists is whole. A copy of another version goes once no process uses
// it: Windows does not rename a folder that holds a running program.
async function runtimeCopy(home: string, from: string): Promise<string> {
  const root = join(home, 'runtime');
  const version = primumVersion() ?? 'unknown';
  const folder = join(root, version);
  if (!existsSync(folder)) {
    const next = `${folder}.new`;
    await rm(next, { recursive: true, force: true });
    await mkdir(next, { recursive: true });
    const install = dirname(process.execPath);
    for (const file of await readdir(install, { withFileTypes: true })) {
      if (file.name === basename(process.execPath)) await copyFile(join(install, file.name), join(next, runtimeExe));
      else if (file.isFile() && extname(file.name).toLowerCase() !== '.exe') await copyFile(join(install, file.name), join(next, file.name));
    }
    await cp(from, join(next, 'bundle'), { recursive: true });
    await rename(next, folder);
  }
  for (const name of await readdir(root)) {
    if (name === version) continue;
    const old = join(root, name);
    const gone = name.endsWith('.gone') ? old : `${old}.gone`;
    try {
      if (gone !== old) await rename(old, gone);
      await rm(gone, { recursive: true, force: true });
    } catch {}
  }
  return folder;
}

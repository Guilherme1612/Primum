import { build as bundle } from 'esbuild';
import { build, type Configuration } from 'electron-builder';
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { bundled } from '../server/src/programs.ts';
import { primumVersion } from '../server/src/version.ts';
import { build as buildWindow, release } from './build.ts';
import { appId } from './src/api.ts';

// Packages Primum for this OS into `release/`: the installer and its latest*.yml, or with
// `--dir` only the unpacked app. The window goes into app.asar. The server, the terminal host
// and the update watcher go as bundles, with node-pty and the release build of the `primum`
// program, into `resources/bundle`: Node runs no .ts file under node_modules, and no program
// runs from inside an asar.

const here = import.meta.dirname;
const root = join(here, '..', '..');
const stage = join(here, 'stage');
const primum = join(root, 'cli', 'target', 'release', bundled.primum);
const version = primumVersion();

if (version === undefined) throw new Error('packages/server/package.json has no version of the form major.minor.patch.');
if (!existsSync(primum)) throw new Error(`Build the primum program first: cargo build --release --manifest-path cli/Cargo.toml (${primum} is missing).`);

await buildWindow(true);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
const entries = [
  [join(root, 'packages', 'server', 'src', 'main.ts'), bundled.server],
  [join(root, 'packages', 'terminal-host', 'src', 'main.ts'), bundled.terminalHost],
  [join(root, 'packages', 'server', 'src', 'update-watch.ts'), bundled.updateWatcher],
] as const;
await Promise.all(
  entries.map(([entry, file]) =>
    bundle({ ...release, entryPoints: [entry], outfile: join(stage, file), bundle: true, platform: 'node', format: 'esm', target: 'node24', external: ['node-pty'], logLevel: 'warning' }),
  ),
);
// node-pty with its native files for this OS only, found where a bundle looks for it.
const pty = join(root, 'node_modules', 'node-pty');
cpSync(pty, join(stage, 'node_modules', 'node-pty'), {
  recursive: true,
  filter: (path) => {
    const [top = '', platform] = relative(pty, path).split(sep);
    if (path.endsWith('.pdb')) return false;
    if (top === 'prebuilds' && platform !== undefined) return platform.startsWith(`${process.platform}-`);
    return top === '' || ['package.json', 'LICENSE', 'lib', 'prebuilds'].includes(top);
  },
});
copyFileSync(primum, join(stage, bundled.primum));

const config: Configuration = {
  appId,
  productName: 'Primum',
  executableName: 'Primum',
  // The server's version is the one version of Primum.
  extraMetadata: { version, description: 'Primum' },
  directories: { output: 'release' },
  files: ['dist/**', '!dist/**/*.map'],
  // electron-builder leaves out a node_modules folder at the top of a copy, so it is a copy too.
  extraResources: [
    { from: 'stage', to: 'bundle' },
    { from: 'stage/node_modules', to: 'bundle/node_modules' },
  ],
  npmRebuild: false,
  // A release file name has no space: Primum's update reads only such names.
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  // Only so that latest*.yml is written; the release workflow uploads the files itself.
  // electron-builder writes the repo only into app-update.yml, which Primum never reads (its
  // update reads the releases through gh), so the value does not matter.
  publish: { provider: 'github', owner: 'Guilherme1612', repo: 'primum' },
  win: { target: 'nsis' },
  nsis: { oneClick: true, perMachine: false, runAfterFinish: true, artifactName: '${productName}-Setup-${version}.${ext}' },
  mac: { identity: '-', hardenedRuntime: false, target: [{ target: 'zip', arch: ['arm64', 'x64'] }] },
  linux: { target: ['AppImage'] },
};

await build({ projectDir: here, config, publish: 'never', dir: process.argv.includes('--dir') });

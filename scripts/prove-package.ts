import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { protocolVersion } from '../packages/server/src/terminal-protocol.ts';
import { parseLatest, releaseFiles, sha512Of, toRelease } from '../packages/server/src/update.ts';
import { primumVersion } from '../packages/server/src/version.ts';

// Proves the release files and the shipped code of a build of `npm run package -w @primum/window`
// for this OS, without installing it: Primum's own update reader accepts the release files the
// workflow would upload (one package for each unpacked app), and the shipped code holds no test
// knob and no stand-in Agent. scripts/prove-windows-app.ts runs the unpacked Windows app.

const root = join(import.meta.dirname, '..');
const release = join(root, 'packages', 'window', 'release');
const version = primumVersion();
// Per OS: the resources folder of each unpacked app, as electron-builder names them in release.
const unpacked: Partial<Record<NodeJS.Platform, string[]>> = {
  win32: ['win-unpacked/resources'],
  darwin: ['mac/Primum.app/Contents/Resources', 'mac-arm64/Primum.app/Contents/Resources'],
  linux: ['linux-unpacked/resources'],
};
const os = releaseFiles[process.platform];
const apps = unpacked[process.platform];
if (os === undefined || apps === undefined) throw new Error(`Primum is not packaged for ${process.platform}.`);
if (version === undefined) throw new Error('packages/server/package.json has no version.');

const ok = (line: string) => process.stdout.write(`ok   ${line}\n`);
function check(passed: boolean, line: string): void {
  if (!passed) throw new Error(`FAILED: ${line}`);
  ok(line);
}

// The release files.
const endings = Object.values(releaseFiles).map(({ suffix }) => suffix);
const uploaded = readdirSync(release).filter((name) => /^latest.*\.yml$/.test(name) || endings.some((ending) => name.endsWith(ending)));
const latest = parseLatest(readFileSync(join(release, os.yml), 'utf8'));
check(latest !== undefined, `parseLatest reads ${os.yml}`);
check(latest?.version === version, `${os.yml} is for version ${version}`);
for (const folder of apps) check(existsSync(join(release, folder)), `the unpacked app ${folder} exists`);
const listed = latest?.files.filter(({ url }) => url.endsWith(os.suffix)) ?? [];
check(listed.length === apps.length && listed.every(({ url }) => uploaded.includes(url)), `${os.yml} lists one package for each of the ${apps.length} unpacked apps, ${listed.map(({ url }) => url).join(', ')}, and each is uploaded`);
for (const { url, sha512 } of listed) check((await sha512Of(join(release, url))) === sha512, `${url} matches the SHA-512 hash in ${os.yml}`);
const notes = execFileSync(process.execPath, [join(root, 'scripts', 'release-notes.ts'), `v${version}`], { encoding: 'utf8' });
const found = toRelease({ tag: `v${version}`, notes, assets: uploaded });
check(found?.version === version && found.protocol === protocolVersion, `the release v${version} reads as version ${version}, terminal host protocol ${protocolVersion}`);
check(found?.assets.length === uploaded.length, `every uploaded name passes the release file name pattern: ${uploaded.join(', ')}`);
let wrongTag = false;
try {
  execFileSync(process.execPath, [join(root, 'scripts', 'release-notes.ts'), 'v0.0.0-wrong'], { stdio: 'ignore' });
} catch {
  wrongTag = true;
}
check(wrongTag, 'release-notes.ts refuses a tag that is not the version');

// The shipped code. The window's code sits uncompressed in app.asar, so a byte search reaches it too.
const shipped = apps.flatMap((folder) => [
  join(release, folder, 'app.asar'),
  ...readdirSync(join(release, folder, 'bundle')).filter((name) => name.endsWith('.mjs')).map((name) => join(release, folder, 'bundle', name)),
]);
for (const file of shipped) {
  const text = readFileSync(file).toString('latin1');
  const found = ['PRIMUM_TEST_', 'Fake agent', 'fake-agent'].filter((mark) => text.includes(mark));
  check(found.length === 0, `${relative(release, file)} holds no test knob and no stand-in Agent${found.length > 0 ? `, but it holds ${found.join(', ')}` : ''}`);
}
process.stdout.write('The package proof passed.\n');

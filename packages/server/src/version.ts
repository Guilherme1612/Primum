// An import, so a bundle carries the version in it.
import manifest from '../package.json' with { type: 'json' };

// `major.minor.patch` with no leading zero and no suffix. Strict, because a version that a
// release gives becomes a folder name.
export type Version = string & { readonly brand: 'Version' };

const pattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export function parseVersion(text: unknown): Version | undefined {
  return typeof text === 'string' && pattern.test(text) ? (text as Version) : undefined;
}

export function isNewer(version: Version, than: Version): boolean {
  const parts = (one: Version) => one.split('.').map(Number);
  const [mine, theirs] = [parts(version), parts(than)];
  const index = mine.findIndex((part, at) => part !== theirs[at]);
  return index !== -1 && (mine[index] ?? 0) > (theirs[index] ?? 0);
}

// A test runs a server that says it is another version.
export function primumVersion(): Version | undefined {
  const test = process.env['PRIMUM_TEST_VERSION'];
  if (process.env['PRIMUM_TEST_MODULES'] === '1' && test !== undefined) return parseVersion(test);
  return parseVersion(manifest.version);
}

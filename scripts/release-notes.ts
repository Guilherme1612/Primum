import { protocolVersion } from '../packages/server/src/terminal-protocol.ts';
import { primumVersion } from '../packages/server/src/version.ts';

// Prints the notes of the release with the tag given, and fails when the tag is not `v` and
// the version in packages/server/package.json. Primum's update reads the protocol line: a
// release without it counts as one that stops the agents.

const tag = process.argv[2];
const version = primumVersion();
if (version === undefined || tag !== `v${version}`) {
  process.stderr.write(`The tag ${tag ?? '(none)'} does not match the version ${version ?? '(none)'} in packages/server/package.json.\n`);
  process.exit(1);
}
process.stdout.write(`Primum ${version}\n\nterminal-host-protocol: ${protocolVersion}\n`);

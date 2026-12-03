import type { Sandbox } from '../../test/harness.ts';
import { hostToolName, installFor } from '../tool-check.ts';
import { github } from './github/module.ts';
import { openCode } from './opencode/module.ts';
import { installFakeOpenCode } from './opencode/fake-server.ts';

// Stand-ins for the Tool check tests, so a test outside this folder names no Agent and no git
// host. The release host's CLI is the fake that `installFakeGitHost` puts on the PATH.

const install = installFor(github.install);

// The row of the release host's CLI. `command`: its install command on this system; null
// where the row names a page instead.
export const releaseTool = { id: github.cli, name: hostToolName(github), command: typeof install === 'string' ? install : null };

// An Agent whose program is older than Primum runs, first on the sandbox PATH. Gives its
// row's name and its update command.
export function installOldAgent(sandbox: Sandbox): { id: string; name: string; update: string } {
  installFakeOpenCode(sandbox).setVersion('1.14.0\n');
  return { id: openCode.id, name: openCode.displayName, update: openCode.version?.update ?? '' };
}

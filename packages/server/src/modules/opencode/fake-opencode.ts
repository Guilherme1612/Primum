import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A stand-in for the `opencode` program in tests: `--version` prints the version in
// `version.txt` beside it; anything else is the TUI, which prints its arguments and waits.
const [folder = '', ...args] = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write(readFileSync(join(folder, 'version.txt'), 'utf8'));
} else {
  process.stdout.write(`fake opencode ${JSON.stringify(args)}\r\n`);
  setInterval(() => {}, 60_000);
}

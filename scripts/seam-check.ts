import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

const root = join(import.meta.dirname, '..');
const modulesFolder = join(root, 'packages', 'server', 'src', 'modules');
const scanned = [
  ...readdirSync(join(root, 'packages')).flatMap((pkg) =>
    ['src', 'test', 'e2e'].map((folder) => join(root, 'packages', pkg, folder)),
  ),
  join(root, 'cli', 'src'),
  join(root, 'cli', 'tests'),
];
const extensions = new Set(['.ts', '.tsx', '.rs', '.css', '.html']);
const skipped = new Set(['node_modules', 'dist', 'test-results', 'target']);
const names = /\b(claude|codex|opencode|github|azure|gh|az)\b/gi;

function* files(folder: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (!skipped.has(entry.name) && path !== modulesFolder) yield* files(path);
    } else if (extensions.has(extname(entry.name))) {
      yield path;
    }
  }
}

const hits: string[] = [];
for (const folder of scanned) {
  for (const file of files(folder)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(names)) {
        hits.push(`${relative(root, file).split(sep).join('/')}:${index + 1}: ${match[0]}`);
      }
    }
  }
}

if (hits.length > 0) {
  process.stderr.write(`The seam check failed: only ${relative(root, modulesFolder).split(sep).join('/')} may name an Agent or a git host.\n`);
  process.stderr.write(`${hits.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('The seam check passed.\n');

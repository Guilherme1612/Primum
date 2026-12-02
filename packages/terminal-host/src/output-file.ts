import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { lastLines, readSavedOutput } from '@primum/server/saved-output';
import { outputLineLimit } from '@primum/server/terminal-protocol';

const slack = 1_000;
// Output with no line break (a progress bar that redraws with \r) passes no line limit.
const byteLimit = 4 * 1024 * 1024;
const byteSlack = 1024 * 1024;

export type OutputFile = {
  write(text: string): void;
  read(): string;
  close(): void;
};

export function openOutputFile(path: string): OutputFile {
  const saved = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let lines = countLines(saved);
  let bytes = Buffer.byteLength(saved);
  let fd = openSync(path, 'a', 0o600);

  function trim(): void {
    closeSync(fd);
    const kept = lastBytes(lastLines(readFileSync(path, 'utf8'), outputLineLimit));
    const temp = `${path}.tmp`;
    writeFileSync(temp, kept, { mode: 0o600 });
    renameSync(temp, path);
    lines = countLines(kept);
    bytes = Buffer.byteLength(kept);
    fd = openSync(path, 'a', 0o600);
  }

  return {
    write(text) {
      writeSync(fd, text);
      lines += countLines(text);
      bytes += Buffer.byteLength(text);
      if (lines > outputLineLimit + slack || bytes > byteLimit + byteSlack) trim();
    },
    read: () => readSavedOutput(path),
    close: () => closeSync(fd),
  };
}

function countLines(text: string): number {
  let count = 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count++;
  return count;
}

function lastBytes(text: string): string {
  const encoded = Buffer.from(text, 'utf8');
  return encoded.length <= byteLimit ? text : encoded.subarray(encoded.length - byteLimit).toString('utf8');
}

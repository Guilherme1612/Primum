import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { outputLineLimit } from './terminal-protocol.ts';

export function outputFolder(home: string): string {
  return join(home, 'terminals');
}

export function savedOutputPath(home: string, terminalId: string): string {
  return join(outputFolder(home), `${terminalId}.log`);
}

// Deletes a terminal's saved output, so the next run with this id starts on a fresh screen.
export function discardSavedOutput(home: string, terminalId: string): void {
  const saved = savedOutputPath(home, terminalId);
  rmSync(saved, { force: true });
  rmSync(`${saved}.tmp`, { force: true });
}

export function readSavedOutput(path: string): string {
  try {
    return lastLines(readFileSync(path, 'utf8'), outputLineLimit);
  } catch {
    return '';
  }
}

export function lastLines(text: string, limit: number): string {
  let index = text.endsWith('\n') ? text.length - 1 : text.length;
  for (let found = 0; found < limit; found++) {
    if (index <= 0) return text;
    index = text.lastIndexOf('\n', index - 1);
    if (index === -1) return text;
  }
  return text.slice(index + 1);
}

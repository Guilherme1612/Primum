import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The user settings in `<home>/settings.json`, which the user edits by hand. A key that
// is missing or wrong keeps its default. The server reads the file once, when it starts.
export type Settings = {
  promptBox: 'dock' | 'line';
};

const defaults: Settings = { promptBox: 'dock' };

export function readSettings(home: string): Settings {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
  } catch {
    return defaults;
  }
  const fields = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return { promptBox: fields['promptBox'] === 'line' ? 'line' : defaults.promptBox };
}

import { readFileSync, watch } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { replaceFile } from './home.ts';
import type { Log, LogLevel } from './log.ts';
import type { Outcome, Parsed } from './outcome.ts';

// The user settings in `<home>/settings.json`, which the user edits by hand. A key that is
// missing keeps its default. A file that does not parse, or a key with a value Primum does
// not take, keeps the last good settings, and the log says so. The server is the one reader
// and the one writer: it reads the file again each time it changes, and `primum settings
// set` writes it.
export type Settings = {
  promptBox: 'dock' | 'line';
  // The root of new Thread worktrees; null: `<home>/worktrees`. A Thread keeps the path it
  // started with.
  worktreeFolder: string | null;
  // `debug` adds detail to the server's log.
  logLevel: LogLevel;
};

type Key = keyof Settings;

// `read` takes a value from the file or from `primum settings set`; undefined: the key does
// not take it.
const keys: { [K in Key]: { read(value: unknown): Settings[K] | undefined; default: Settings[K]; takes: string; example: string } } = {
  promptBox: { read: (value) => (value === 'dock' || value === 'line' ? value : undefined), default: 'dock', takes: 'dock or line', example: 'line' },
  worktreeFolder: {
    read: (value) => (typeof value === 'string' && isAbsolute(value) ? value : undefined),
    default: null,
    takes: 'a full path, such as C:\\wt or /home/me/wt',
    example: 'D:\\worktrees',
  },
  logLevel: { read: (value) => (value === 'info' || value === 'debug' ? value : undefined), default: 'info', takes: 'info or debug', example: 'debug' },
};

const keyNames = Object.keys(keys) as Key[];

const isKey = (name: string): name is Key => Object.hasOwn(keys, name);

export type SettingsFile = {
  current(): Settings;
  // `primum settings set`: writes one key and keeps every other key of the file, known or not.
  set(params: SettingsSetParams): Outcome;
  close(): void;
};

const fileName = 'settings.json';
// An editor can write the file in more than one step; the read waits for the last one.
const settleMs = 50;

export function watchSettings(home: string, log: Log, onChange: () => void): SettingsFile {
  const path = join(home, fileName);
  let settings = Object.fromEntries(keyNames.map((key) => [key, keys[key].default])) as Settings;
  // True when the settings changed.
  const reread = (): boolean => {
    const fields = readFields(path);
    if (!fields.ok) {
      log.write({ event: 'settings-bad', key: null });
      return false;
    }
    const read = toSettings(fields.params, log, settings);
    if (JSON.stringify(read) === JSON.stringify(settings)) return false;
    settings = read;
    return true;
  };
  reread();
  let timer: NodeJS.Timeout | undefined;
  // The folder, not the file: an editor may replace the file, and it may not exist yet.
  const watcher = watch(home, (_event, name) => {
    if (name !== null && name !== fileName) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!reread()) return;
      log.write({ event: 'settings-read' });
      onChange();
    }, settleMs);
  });

  return {
    current: () => settings,
    set({ key, value }) {
      const fields = readFields(path);
      if (!fields.ok) return { result: 'refused', message: fields.problem };
      const next = { ...fields.params };
      if (value === null) delete next[key];
      else next[key] = value;
      replaceFile(path, `${JSON.stringify(next, null, 2)}\n`);
      settings = toSettings(next, log, settings);
      log.write({ event: 'settings-set', key });
      onChange();
      const note = key === 'worktreeFolder' ? ' New Threads start there; a Thread that has a Thread worktree keeps it.' : '';
      return { result: 'ok', text: `Set ${key} to ${value ?? 'its default'}.${note}` };
    },
    close() {
      clearTimeout(timer);
      watcher.close();
    },
  };
}

// A missing key takes its default; a key with a value it does not take keeps the one in `last`.
function toSettings(fields: Record<string, unknown>, log: Log, last: Settings): Settings {
  const valueOf = <K extends Key>(key: K): Settings[K] => {
    const given = fields[key];
    if (given === undefined || given === null) return keys[key].default;
    const read = keys[key].read(given);
    if (read !== undefined) return read;
    log.write({ event: 'settings-bad', key });
    return last[key];
  };
  return Object.fromEntries(keyNames.map((key) => [key, valueOf(key)])) as Settings;
}

// The keys of the file as they are, with the ones Primum does not know. A missing file has none.
function readFields(path: string): Parsed<Record<string, unknown>> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { ok: true, params: {} };
    return { ok: false, problem: `Primum cannot read ${path}.` };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return { ok: true, params: value as Record<string, unknown> };
  } catch {}
  return { ok: false, problem: `${path} does not hold one JSON object. Fix it by hand first: Primum does not write over it.` };
}

export type SettingsSetParams = { key: Key; value: string | null };

export const settingsKeyHelp = [
  ...keyNames.map((key) => `primum settings set ${key} ${keys[key].example}   (${keys[key].takes})`),
  'primum settings set worktreeFolder ""   (back to its default)',
];

const keyHelp = `The keys: ${keyNames.map((key) => `${key} (${keys[key].takes})`).join(', ')}. "" sets a key back to its default.`;

export function parseSettingsSet(args: readonly string[]): Parsed<SettingsSetParams> {
  const [key, value, ...extra] = args;
  if (key === undefined || value === undefined || extra.length > 0) return { ok: false, problem: `Give one <key> and one <value>. ${keyHelp}` };
  if (!isKey(key)) return { ok: false, problem: `There is no setting ${key}. ${keyHelp}` };
  if (value === '') return { ok: true, params: { key, value: null } };
  return keys[key].read(value) === undefined ? { ok: false, problem: `${key} is ${keys[key].takes}.` } : { ok: true, params: { key, value } };
}

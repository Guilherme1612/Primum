import { statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import type { AgentModule } from './agent-module.ts';
import { isRepoVar } from './git.ts';
import type { TerminalSize, TerminalSpec } from './terminal-protocol.ts';

const windows = process.platform === 'win32';

export function findProgram(command: string): string | undefined {
  if (isAbsolute(command)) return isFile(command) ? command : undefined;
  const folders = (process.env['PATH'] ?? '').split(delimiter).filter((folder) => folder !== '');
  const extensions = windows
    ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext !== '')
    : [''];
  for (const folder of folders) {
    for (const ext of extname(command) === '' ? extensions : ['']) {
      const candidate = join(folder, command + ext.toLowerCase());
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export type Launch = {
  module: AgentModule;
  program: string;
  args: readonly string[];
  worktree: string;
  // A confirmed Setup command: it runs first, in the same terminal, and the Agent
  // starts only when it succeeds, so a failure stays on screen.
  setup: string | null;
  size: TerminalSize;
  // The folder of the `primum` program, which goes first on the PATH.
  bin: string;
};

export function terminalSpec(launch: Launch): TerminalSpec | { problem: string } {
  const env = agentEnv(launch.module, launch.bin);
  const base = { cwd: launch.worktree, env, ...launch.size };
  if (!windows) {
    if (launch.setup === null) return { ...base, file: launch.program, args: [...launch.args] };
    return { ...base, file: '/bin/sh', args: ['-c', `${launch.setup} && exec "$0" "$@"`, launch.program, ...launch.args] };
  }
  const batch = /^\.(cmd|bat)$/i.test(extname(launch.program));
  if (launch.setup === null && !batch) return { ...base, file: launch.program, args: [...launch.args] };

  // cmd.exe reads one command line, so every argument goes in double quotes; a quote
  // or a percent sign inside one would change what cmd runs.
  const words = [launch.program, ...launch.args];
  const unsafe = words.find((word) => /["%\r\n]/.test(word));
  if (unsafe !== undefined) return { problem: `Primum cannot pass ${JSON.stringify(unsafe)} to cmd.exe.` };
  const agent = words.map((word) => `"${word}"`).join(' ');
  const line = launch.setup === null ? agent : `${launch.setup} && ${agent}`;
  const cmd = process.env['ComSpec'] || join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
  return { ...base, file: cmd, args: `/d /s /c "${line}"` };
}

// The variables that tie a terminal to its Thread. A `primum` call or a hook from inside
// sends the token, and the server then holds the call to this Thread's reach.
export function forThread(spec: TerminalSpec, threadId: number, token: string): TerminalSpec {
  return { ...spec, env: { ...spec.env, PRIMUM_THREAD: String(threadId), PRIMUM_THREAD_TOKEN: token } };
}

// Primum's own environment, minus what would make Electron's binary act as Node, what ties
// git to one repo, and what leaks from an Agent that Primum itself runs in, plus what the module asks for, with
// `primum` first on the PATH.
export function agentEnv(module: AgentModule, bin: string): Record<string, string> {
  const nested = module.nestedEnv && process.env[module.nestedEnv.marker] !== undefined ? module.nestedEnv.remove : [];
  const removed = (key: string) => {
    const name = key.toUpperCase();
    if (name === 'ELECTRON_RUN_AS_NODE' || isRepoVar(name)) return true;
    return nested.some((pattern) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
  };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !removed(key)) env[key] = value;
  }
  Object.assign(env, module.env);
  // Windows spells it `Path`, and a second spelling would make a second variable.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = env[pathKey] ? `${bin}${delimiter}${env[pathKey]}` : bin;
  return env;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

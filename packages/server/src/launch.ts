import { statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import type { AgentModule } from './agent-module.ts';
import { isRepoVar } from './git.ts';
import { bundleVariable } from './programs.ts';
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
  if (launch.setup === null) {
    const start = terminalStart(launch.program, launch.args);
    return 'problem' in start ? start : { ...base, ...start };
  }
  if (!windows) {
    return { ...base, file: '/bin/sh', args: ['-c', `${launch.setup} && exec "$0" "$@"`, launch.program, ...launch.args] };
  }
  const agent = cmdLine([launch.program, ...launch.args]);
  if (typeof agent !== 'string') return agent;
  return { ...base, file: comSpec(), args: `/d /s /c "${launch.setup} && ${agent}"` };
}

// How to start `program` with no shell. On Windows a batch file runs through cmd.exe, whose
// arguments are then one quoted command line that must reach it as it is (`verbatim`).
export function commandFor(program: string, args: readonly string[]): { file: string; args: string[]; verbatim: boolean } | { problem: string } {
  if (!windows || !isBatch(program)) return { file: program, args: [...args], verbatim: false };
  const line = cmdLine([program, ...args]);
  if (typeof line !== 'string') return line;
  return { file: comSpec(), args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

// The `file` and `args` of a TerminalSpec that start `program` with no shell. The terminal
// host passes a string of args to the process as it is, as `verbatim` needs.
export function terminalStart(program: string, args: readonly string[]): Pick<TerminalSpec, 'file' | 'args'> | { problem: string } {
  const command = commandFor(program, args);
  if ('problem' in command) return command;
  return { file: command.file, args: command.verbatim ? command.args.join(' ') : command.args };
}

const isBatch = (program: string) => /^\.(cmd|bat)$/i.test(extname(program));

// cmd.exe reads one command line, so every argument goes in double quotes; a quote or a
// percent sign inside one would change what cmd runs.
function cmdLine(words: readonly string[]): string | { problem: string } {
  const unsafe = words.find((word) => /["%\r\n]/.test(word));
  if (unsafe !== undefined) return { problem: `Primum cannot pass ${JSON.stringify(unsafe)} to cmd.exe.` };
  return words.map((word) => `"${word}"`).join(' ');
}

// The variables that tie a terminal to its Thread. A `primum` call or a hook from inside
// sends the token, and the server then holds the call to this Thread's reach.
export function forThread(spec: TerminalSpec, threadId: number, token: string): TerminalSpec {
  return { ...spec, env: { ...spec.env, PRIMUM_THREAD: String(threadId), PRIMUM_THREAD_TOKEN: token } };
}

// Primum's own environment, minus what would make Electron's binary act as Node, what points
// Primum at its installed programs (a Primum test in a Thread must run from source) and what
// ties git to one repo, with `primum` first on the PATH. A Thread shell runs in it.
export function primumEnv(bin: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE' && name !== bundleVariable && !isRepoVar(name)) env[key] = value;
  }
  // Windows spells it `Path`, and a second spelling would make a second variable.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = env[pathKey] ? `${bin}${delimiter}${env[pathKey]}` : bin;
  return env;
}

// `primumEnv`, minus what leaks from an Agent that Primum itself runs in, plus what the module
// asks for.
export function agentEnv(module: AgentModule, bin: string): Record<string, string> {
  const env = primumEnv(bin);
  if (module.nestedEnv && process.env[module.nestedEnv.marker] !== undefined) {
    const nested = module.nestedEnv.remove;
    for (const key of Object.keys(env)) {
      const name = key.toUpperCase();
      if (nested.some((pattern) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern))) delete env[key];
    }
  }
  return { ...env, ...module.env };
}

// The user's own shell for a Thread shell: the one ComSpec names on Windows, else SHELL. It
// gets no thread token, so a `primum` call from it acts as the Thread while it runs inside the
// Thread worktree, and has the user's rights elsewhere.
export function shellSpec(worktree: string, size: TerminalSize, bin: string): TerminalSpec {
  const file = windows ? comSpec() : process.env['SHELL'] || '/bin/sh';
  return { file, args: [], cwd: worktree, env: primumEnv(bin), ...size };
}

function comSpec(): string {
  return process.env['ComSpec'] || join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

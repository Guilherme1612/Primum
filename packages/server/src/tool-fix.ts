import { dirname } from 'node:path';
import { findProgram, primumEnv, terminalStart } from './launch.ts';
import type { Deps, Outcome, Parsed } from './outcome.ts';
import { discardSavedOutput } from './saved-output.ts';
import { signInIdOf, toolIdPattern } from './terminal-protocol.ts';
import { hostToolName } from './tool-check.ts';
import { addToUserPath, primumPathState } from './user-path.ts';

// The fixes the Tool check page offers that change something: a git host CLI's own sign-in
// in a terminal, and primum on the user's PATH.

const signInSize = { cols: 100, rows: 24 };

export type SignInParams = { tool: string };

export function parseSignIn(args: readonly string[]): Parsed<SignInParams> {
  const [tool, ...extra] = args;
  if (tool === undefined || extra.length > 0 || !toolIdPattern.test(tool)) {
    return { ok: false, problem: 'Name one tool: the name of a git host CLI, as the Tool check shows it.' };
  }
  return { ok: true, params: { tool } };
}

// `primum sign-in <tool>`: runs the CLI's own sign-in in the terminal `sign-in-<tool>`, in the
// Primum folder, with the environment a Thread shell gets, so the CLI may ask its questions.
// A run before it ends first, and its output goes.
export async function signIn({ tool }: SignInParams, { hosts, host, home, primum }: Deps): Promise<Outcome> {
  const module = hosts.find((candidate) => candidate.cli === tool);
  if (!module) {
    return { result: 'refused', message: `Primum knows no git host CLI named ${tool}. It knows ${hosts.map((one) => one.cli).join(', ')}.` };
  }
  const start = module.start(findProgram);
  if (start === undefined) return { result: 'refused', message: `Primum could not find ${tool} on the PATH. Install it first; the Tool check shows how.` };
  const command = terminalStart(start.program, [...start.args, ...module.signIn]);
  if ('problem' in command) return { result: 'refused', message: command.problem };
  const id = signInIdOf(tool);
  await host.forget(id);
  discardSavedOutput(home, id);
  await host.start(id, { ...command, cwd: home, env: primumEnv(dirname(primum)), ...signInSize });
  return { result: 'ok', text: `Opened the sign-in of ${tool} in a terminal. The Tool check shows it under the row ${hostToolName(module)}.` };
}

// `primum path add`: adds the folder of the primum program to the user's PATH, on Windows.
export async function pathAdd(_params: object, { primum }: Deps): Promise<Outcome> {
  const bin = dirname(primum);
  const { line } = await primumPathState(bin);
  if (line !== null) {
    return {
      result: 'refused',
      message: `Primum adds itself to the PATH on Windows only. Here, add this line to your shell profile (such as ~/.zshrc or ~/.bashrc), then open a new terminal:\n${line}`,
    };
  }
  let added: 'added' | 'present';
  try {
    added = await addToUserPath(bin);
  } catch (error) {
    return { result: 'failed', message: `Primum could not change your PATH: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (added === 'present') return { result: 'ok', text: `${bin} is on your PATH already.` };
  return { result: 'ok', text: `Added ${bin} to your PATH. Programs you start from now on find primum; a terminal that is open already does not.` };
}

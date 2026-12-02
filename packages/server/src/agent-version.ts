import { execFile } from 'node:child_process';
import type { AgentModule } from './agent-module.ts';
import { agentEnv, commandFor } from './launch.ts';

const versionTimeoutMs = 20_000;

// Why Primum does not start this Agent program: older than the module's minimum, or no
// version Primum can read. Undefined when it may start.
export async function versionProblem(agent: AgentModule, program: string, bin: string): Promise<string | undefined> {
  const { version } = agent;
  if (!version) return undefined;
  const printed = await printedVersion(program, version.args, agentEnv(agent, bin));
  const found = printed === undefined ? undefined : /(\d+)\.(\d+)(?:\.(\d+))?/.exec(printed);
  const needs = `Primum runs ${agent.displayName} ${version.minimum} or newer`;
  if (!found) return `Primum cannot read the version of ${agent.displayName} (${program}). ${needs}.`;
  if (compare(parts(found[0]), parts(version.minimum)) >= 0) return undefined;
  return `${needs}, and this one is ${found[0]}. Update it with \`${version.update}\`, then run this again.`;
}

function parts(version: string): number[] {
  const numbers = version.split('.').map(Number);
  return [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0];
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < 3; index++) {
    const step = (a[index] ?? 0) - (b[index] ?? 0);
    if (step !== 0) return step;
  }
  return 0;
}

// What the program prints, in the environment its Thread terminal gets.
function printedVersion(program: string, args: readonly string[], env: Record<string, string>): Promise<string | undefined> {
  const command = commandFor(program, args);
  if ('problem' in command) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      command.file,
      command.args,
      { env, timeout: versionTimeoutMs, windowsHide: true, windowsVerbatimArguments: command.verbatim, encoding: 'utf8' },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

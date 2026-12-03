import { dirname } from 'node:path';
import type { AgentModule } from './agent-module.ts';
import { agentEnv, findProgram } from './launch.ts';
import type { Deps } from './outcome.ts';
import { readVersion } from './tool-version.ts';

// What the last version read found for each Agent: why it is too old, or null. The New thread
// dialog shows an Agent that is too old as an option it cannot pick. `changed` runs when an
// Agent's answer changes.
export type AgentVersions = { tooOld(id: string): string | null; set(id: string, tooOld: string | null): void };

export function openAgentVersions(changed: () => void): AgentVersions {
  const found = new Map<string, string | null>();
  return {
    tooOld: (id) => found.get(id) ?? null,
    set(id, tooOld) {
      const before = found.get(id) ?? null;
      found.set(id, tooOld);
      if (before !== tooOld) changed();
    },
  };
}

// Reads the Agent's version and records whether it is too old; null when its program is not
// on the PATH, which is not too old.
export async function readAgent(
  deps: Pick<Deps, 'primum' | 'agentVersions'>,
  agent: AgentModule,
): Promise<{ version: string | null; tooOld: string | null } | null> {
  const program = findProgram(agent.command);
  if (program === undefined) {
    deps.agentVersions.set(agent.id, null);
    return null;
  }
  const version = await agentVersion(agent, program, dirname(deps.primum));
  const tooOld = tooOldText(agent, version, program);
  deps.agentVersions.set(agent.id, tooOld);
  return { version, tooOld };
}

// Reads every Agent that has a minimum, so the New thread dialog knows which are too old
// before the Tool check first opens. An Agent with no minimum is never too old.
export async function readTooOld(deps: Pick<Deps, 'primum' | 'agentVersions' | 'modules'>): Promise<void> {
  await Promise.all(deps.modules.filter((agent) => agent.version !== undefined).map((agent) => readAgent(deps, agent)));
}

// The version the Agent program prints, in the environment its Thread terminal gets.
export function agentVersion(agent: AgentModule, program: string, bin: string): Promise<string | null> {
  return readVersion(program, agent.version?.args ?? ['--version'], agentEnv(agent, bin));
}

// Why this version is too old for Primum, in plain words; null when the module names no
// minimum or the version meets it.
function tooOldText(agent: AgentModule, version: string | null, program: string): string | null {
  if (!agent.version) return null;
  const needs = `Primum runs ${agent.displayName} ${agent.version.minimum} or newer`;
  if (version === null) return `Primum cannot read the version of ${agent.displayName} (${program}). ${needs}.`;
  if (compare(parts(version), parts(agent.version.minimum)) >= 0) return null;
  return `${needs}, and this one is ${version}. Update it with \`${agent.version.update}\`, then run this again.`;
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

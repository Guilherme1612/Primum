import type { AgentModule } from '../agent-module.ts';
import type { GitHostModule } from '../git-host-module.ts';
import { testing } from '../test-knobs.ts';
import type { ReleaseHost } from '../update.ts';
import { claudeCode } from './claude-code/module.ts';
import { codex } from './codex/module.ts';
import { fakeAgents } from './fake-agent/module.ts';
import { azureDevOps } from './azure-devops/module.ts';
import { github, githubReleases } from './github/module.ts';
import { openCode } from './opencode/module.ts';

// PRIMUM_RELEASE is read here too, so that esbuild drops the stand-ins from a release bundle.
export function agentModules(): readonly AgentModule[] {
  return !globalThis.PRIMUM_RELEASE && testing() ? [claudeCode, codex, openCode, ...fakeAgents()] : [claudeCode, codex, openCode];
}

export function gitHostModules(): readonly GitHostModule[] {
  return [github, azureDevOps];
}

// Where Primum finds its own new versions.
export function releaseHost(): ReleaseHost {
  return { module: github, source: githubReleases };
}

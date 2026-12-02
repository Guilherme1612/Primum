import type { AgentModule } from '../agent-module.ts';
import type { GitHostModule } from '../git-host-module.ts';
import type { ReleaseHost } from '../update.ts';
import { claudeCode } from './claude-code/module.ts';
import { codex } from './codex/module.ts';
import { fakeAgent, fakeChatAgent } from './fake-agent/module.ts';
import { azureDevOps } from './azure-devops/module.ts';
import { github, githubReleases } from './github/module.ts';
import { openCode } from './opencode/module.ts';

export function agentModules(): readonly AgentModule[] {
  return process.env['PRIMUM_TEST_MODULES'] === '1' ? [claudeCode, codex, openCode, fakeAgent, fakeChatAgent] : [claudeCode, codex, openCode];
}

export function gitHostModules(): readonly GitHostModule[] {
  return [github, azureDevOps];
}

// Where Primum finds its own new versions.
export function releaseHost(): ReleaseHost {
  return { module: github, source: githubReleases };
}

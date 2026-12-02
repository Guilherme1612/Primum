import type { AgentModule } from '../agent-module.ts';
import type { GitHostModule } from '../git-host-module.ts';
import { claudeCode } from './claude-code/module.ts';
import { fakeAgent, fakeChatAgent } from './fake-agent/module.ts';
import { github } from './github/module.ts';

export function agentModules(): readonly AgentModule[] {
  return process.env['PRIMUM_TEST_MODULES'] === '1' ? [claudeCode, fakeAgent, fakeChatAgent] : [claudeCode];
}

export function gitHostModules(): readonly GitHostModule[] {
  return [github];
}

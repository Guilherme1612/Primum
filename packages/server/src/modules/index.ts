import type { AgentModule } from '../agent-module.ts';
import { claudeCode } from './claude-code/module.ts';
import { fakeAgent, fakeChatAgent } from './fake-agent/module.ts';

export function agentModules(): readonly AgentModule[] {
  return process.env['PRIMUM_TEST_MODULES'] === '1' ? [claudeCode, fakeAgent, fakeChatAgent] : [claudeCode];
}

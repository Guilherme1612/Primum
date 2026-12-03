import { join } from 'node:path';
import { everyOs, type AgentModule, type ChatReader } from '../../agent-module.ts';
import { isChatBlock, parseChatBlock, type ChatBlock } from '../../chat.ts';
import { claudeHookReport } from '../claude-code/hooks.ts';

// The two stand-in Agents for the tests. Only a function, so that a release bundle, which
// never calls it, leaves the whole file out (see test-knobs.ts).
export function fakeAgents(): AgentModule[] {
  const program = join(import.meta.dirname, 'agent.ts');
  const fake: AgentModule = {
    id: 'fake',
    displayName: 'Fake agent',
    command: process.execPath,
    install: everyOs('fake agent: nothing to install'),
    // Electron's binary in the app runs as Node only with this variable.
    env: { ELECTRON_RUN_AS_NODE: '1' },
    startArgs: ({ sessionId }) => [program, 'start', sessionId],
    resumeArgs: ({ sessionId }) => [program, 'resume', sessionId],
    hookReport: claudeHookReport,
    hookHint: "Fake agent skips Primum's hooks until you trust them.",
    titleSignal: (title) => (title === 'fake working' ? 'working' : title === 'fake idle' ? 'idle' : undefined),
  };
  const fakeChat: AgentModule = {
    ...fake,
    id: 'fake-chat',
    displayName: 'Fake agent with a Chat view',
    hookHint: undefined,
    startArgs: ({ sessionId }) => [program, 'start', sessionId, '--chat'],
    resumeArgs: ({ sessionId }) => [program, 'resume', sessionId, '--chat'],
    reader: fakeReader,
    declineKeys: (text) => ['no, instead: ', text, '\r'],
    slashCommands: async () => [
      { name: 'model', description: 'Fake: pick a model', argumentHint: '[model]' },
      { name: 'fake-skill', description: 'Fake: a skill from a plugin', argumentHint: '' },
    ],
    menuCommands: { model: 'bare' },
  };
  return [fake, fakeChat];
}

const fakeReader: ChatReader = {
  hook(event, input) {
    if (event !== 'Block') return undefined;
    const { turn, block } = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    if (typeof turn !== 'string') return { drift: 'Block.turn' };
    const parsed = parseChatBlock(block);
    if (!isChatBlock(parsed)) return { drift: parsed.unknown };
    return { turn, change: (blocks) => withBlock(blocks, parsed) };
  },
};

function withBlock(blocks: readonly ChatBlock[], block: ChatBlock): ChatBlock[] {
  const at = 'id' in block ? blocks.findIndex((one) => 'id' in one && one.id === block.id) : -1;
  return at < 0 ? [...blocks, block] : blocks.map((one, index) => (index === at ? block : one));
}

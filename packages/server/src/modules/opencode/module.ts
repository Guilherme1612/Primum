import { everyOs, type AgentModule } from '../../agent-module.ts';
import { command, minimumVersion, resumeArgs, sessionPattern, updateCommand, versionArgs } from './facts.ts';
import { addNoteLine } from './note.ts';
import { watchOpenCode } from './watch.ts';

// OpenCode runs its sessions in one shared server per user, which also runs the Agent's
// shell commands, so no thread token reaches a `primum` call from it: the folder rule makes
// that call act as the Thread. Primum learns the Thread's session from the server and keeps
// it, so a resume opens the same session.
export const openCode: AgentModule = {
  id: 'opencode',
  displayName: 'OpenCode',
  command,
  install: everyOs(updateCommand),
  machineChange:
    'OpenCode: before the first OpenCode Thread, Primum adds one instructions line to your OpenCode config that points to its note in the Primum folder; take the line out to turn it off.',
  startArgs: () => [],
  resumeArgs: ({ sessionId }) => (sessionPattern.test(sessionId) ? resumeArgs(sessionId) : []),
  version: { args: versionArgs, minimum: minimumVersion, update: updateCommand },
  beforeStart: ({ home, primum }) => addNoteLine(home, primum, process.env),
  watch: watchOpenCode,
};

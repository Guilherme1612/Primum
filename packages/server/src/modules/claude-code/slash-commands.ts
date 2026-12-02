import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { AgentRun } from '../../agent-module.ts';
import type { SlashCommand } from '../../chat.ts';

// Claude Code 2.1.333 lists its `/` commands (built-ins, skills and plugin commands) in
// the answer to the `initialize` control request of a headless session, in under a
// second and with no model turn.
const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
const answerTimeoutMs = 20_000;
const exitWaitMs = 3_000;

export async function initializeCommands({ program, cwd, env }: AgentRun): Promise<SlashCommand[]> {
  // A batch file needs cmd.exe.
  if (/\.(cmd|bat)$/i.test(program)) throw new Error('The Agent program is a batch file.');
  const child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  try {
    return await answer(child);
  } finally {
    await end(child);
  }
}

function answer(child: ChildProcess): Promise<SlashCommand[]> {
  const requestId = `primum-${process.pid}-${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No answer to initialize.')), answerTimeoutMs);
    const done = (finish: () => void) => {
      clearTimeout(timer);
      finish();
    };
    child.once('error', (error) => done(() => reject(error)));
    child.once('close', () => done(() => reject(new Error('The Agent exited before it answered.'))));
    if (!child.stdout || !child.stdin) return done(() => reject(new Error('No pipes.')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const commands = commandsOf(line, requestId);
      if (commands) done(() => resolve(commands));
    });
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } })}\n`);
  });
}

// `{type: control_response, response: {subtype: success, request_id, response: {commands}}}`
export function commandsOf(line: string, requestId: string): SlashCommand[] | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  const field = (value: unknown, key: string): unknown =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  if (field(message, 'type') !== 'control_response') return undefined;
  const response = field(message, 'response');
  if (field(response, 'request_id') !== requestId || field(response, 'subtype') !== 'success') return undefined;
  const commands = field(field(response, 'response'), 'commands');
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((command: unknown) => {
    const name = field(command, 'name');
    if (typeof name !== 'string' || !/^[\w:.-]{1,100}$/.test(name)) return [];
    const text = (key: string) => {
      const value = field(command, key);
      return typeof value === 'string' ? value.slice(0, 300) : '';
    };
    return [{ name, description: text('description'), argumentHint: text('argumentHint') }];
  });
}

// Closing stdin ends the session, and Claude Code then ends what it started (MCP servers).
// If it does not exit in time, its whole process tree goes.
async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = once(child, 'exit').then(() => true, () => true);
  const waited = () => Promise.race([exited, new Promise<false>((resolve) => setTimeout(() => resolve(false), exitWaitMs))]);
  child.stdin?.end();
  if (await waited()) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
  } else {
    child.kill('SIGKILL');
  }
  await waited();
}

import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// A fake `codex` for the tests: it appends its arguments as one JSON line to the file that
// PRIMUM_FAKE_CODEX_ARGV names, takes each hook command from its `-c hooks.<Event>=...`
// arguments, and runs that command through a shell, as Codex is assumed to do.
//
// It echoes each chunk it gets, and runs each typed line that is one of these:
//   session      the `SessionStart` hook
//   prompt       the `UserPromptSubmit` hook: a turn starts
//   ask [list]   a shell call that asks: `PreToolUse`, then `PermissionRequest`, which waits
//                for the decision; it prints the decision. With `list`, the command is an
//                array of words.
//   question     a `request_user_input` call: its `PreToolUse`
//   done-tool    the `PostToolUse` of the newest call
//   stop         the `Stop` hook: the turn ends
//   interrupt    the `Interrupt` hook
//   crash        it exits with 1, with no hook
//   osc <state> [<kind>]  prints an OSC 7501 report
//   title <text>          sets the terminal title

const say = (text: string) => process.stdout.write(`${text}\r\n`);
const args = process.argv.slice(2);

const argvFile = process.env['PRIMUM_FAKE_CODEX_ARGV'];
if (argvFile) appendFileSync(argvFile, `${JSON.stringify(args)}\n`);

const hookCommands = new Map<string, string>();
for (const arg of args) {
  const found = /^hooks\.([A-Za-z]+)=\[\{hooks=\[\{type='command',command='([^']*)'\}\]\}\]$/.exec(arg);
  if (found?.[1] && found[2]) hookCommands.set(found[1], found[2]);
}

say(`fake codex ${args.includes('resume') ? 'resumed' : 'started'} with ${hookCommands.size} hooks`);
say(`fake codex pid ${process.pid}`);

let calls = 0;
const started: { id: string; fields: Record<string, unknown> }[] = [];

function runHook(event: string, fields: Record<string, unknown>): Promise<{ output: string; exitCode: number | null }> {
  const command = hookCommands.get(event);
  if (command === undefined) return Promise.resolve({ output: '', exitCode: null });
  const input = JSON.stringify({ session_id: 'fake-codex-session', cwd: process.cwd(), hook_event_name: event, ...fields });
  return new Promise((resolveRun) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', (error) => resolveRun({ output: error.message, exitCode: null }));
    child.on('close', (exitCode) => resolveRun({ output, exitCode }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function hook(event: string, fields: Record<string, unknown> = {}): Promise<string> {
  const ran = await runHook(event, fields);
  say(`fake codex hook ${event} exit ${ran.exitCode}${ran.output.trim() === '' ? ' quiet' : ''}`);
  return ran.output;
}

async function startCall(fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const call = { id: `fake-codex-call-${++calls}`, fields };
  started.push(call);
  await hook('PreToolUse', { ...fields, tool_use_id: call.id });
  return fields;
}

function decisionOf(stdout: string): string {
  if (stdout.trim() === '') return 'none';
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; decision: { behavior: string } } };
  return `${parsed.hookSpecificOutput.hookEventName} ${parsed.hookSpecificOutput.decision.behavior}`;
}

let typed = '';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (data: Buffer) => {
  const text = data.toString('utf8');
  say(`fake codex got ${JSON.stringify(text)}`);
  if (text.startsWith('\x1b')) return;
  typed += text;
  const parts = typed.split(/[\r\n]/);
  typed = parts.pop() ?? '';
  for (const line of parts) if (line.trim() !== '') void runLine(line.trim());
});

async function runLine(line: string): Promise<void> {
  const [word = '', ...rest] = line.split(/ +/);
  if (word === 'session') {
    await hook('SessionStart', { source: 'startup' });
  } else if (word === 'prompt') {
    await hook('UserPromptSubmit', { prompt: 'fake prompt words' });
  } else if (word === 'ask') {
    const command = rest[0] === 'list' ? ['git', 'push', 'origin'] : 'fake command words';
    const fields = await startCall({ tool_name: 'Bash', tool_input: { command } });
    const output = await hook('PermissionRequest', fields);
    say(`fake codex decision ${decisionOf(output)}`);
  } else if (word === 'question') {
    await startCall({ tool_name: 'request_user_input', tool_input: { questions: [{ question: 'Which color?' }] } });
  } else if (word === 'done-tool') {
    const call = started.pop();
    if (call) await hook('PostToolUse', { ...call.fields, tool_use_id: call.id, tool_response: 'fake output' });
  } else if (word === 'stop') {
    await hook('Stop', {});
  } else if (word === 'interrupt') {
    await hook('Interrupt', {});
  } else if (word === 'crash') {
    process.exit(1);
  } else if (word === 'osc') {
    const [state, kind] = rest;
    process.stdout.write(`\x1b]7501;state=${state}${kind ? `:kind=${kind}` : ''}\x1b\\`);
  } else if (word === 'title') {
    process.stdout.write(`\x1b]0;${rest.join(' ')}\x07`);
  }
}

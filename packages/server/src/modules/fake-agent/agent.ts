import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

// The fake agent: prints like a terminal program and keeps printing a counter.
// Usage: agent.ts start|resume <session id>
// PRIMUM_FAKE_AGENT_LINES=<n> prints n numbered lines first, to fill the saved output.
// PRIMUM_FAKE_AGENT_TICK_MS=<ms> sets the time between two ticks (200 ms).
//
// It echoes each chunk it gets, and runs each typed line that is one of these:
//   work         the `UserPromptSubmit` hook: a turn starts
//   finish       the `Stop` hook: the turn ends
//   busy-finish  the `Stop` hook while background work goes on
//   ask          a Bash call that asks: `PreToolUse`, then `PermissionRequest`, which waits
//                for the decision; it prints the decision and, on allow, ends the call
//   ask-sub      the same from a subagent
//   question     an `AskUserQuestion` call that asks, the same way; it prints the answers
//   yes          the user answers in the terminal: the oldest call that asks ends
//   crash        the `StopFailure` hook, then it exits with 1
//   die          it exits with 1, with no hook
//   osc <state> [<kind>]  prints an OSC 7501 report
//   title <text>          sets the terminal title
//   probe                 prints the OSC 7501 probe; the answer comes back as input
//   run <args>            runs `primum <args>` and prints what it printed
//   token-hash            prints the SHA-256 of its thread token, never the token
// A hook runs `primum hook fake <event>` from the PATH, as a real Agent's hook does, with
// the input in Claude Code's format.
//
// With `--chat` it is the `fake-chat` Agent, with a Chat view reader: any other typed
// line is a prompt, answered with one turn of `Block` hooks (the prompt, a reply, a
// command and the turn's end), and the line `drift` sends a block of a kind no one knows.

const [mode, sessionId, flag] = process.argv.slice(2);
const chat = flag === '--chat';
const agent = chat ? 'fake-chat' : 'fake';
let turns = 0;
const say = (text: string) => process.stdout.write(`${text}\r\n`);

say(`fake agent ${mode === 'resume' ? 'resumed' : 'started'} session ${sessionId}`);
say(`folder: ${process.cwd()}`);
// Its own pid, so that a test can kill it as a reboot would (the pseudo console gives none).
say(`fake agent pid ${process.pid}`);

const lines = Number(process.env['PRIMUM_FAKE_AGENT_LINES'] ?? 0);
if (lines > 0) {
  const numbered = Array.from({ length: lines }, (_, index) => `line ${index + 1}`);
  process.stdout.write(`${numbered.join('\r\n')}\r\n`);
}

let tick = 0;
setInterval(() => say(`tick ${++tick}`), Number(process.env['PRIMUM_FAKE_AGENT_TICK_MS'] ?? 200));

const hooks: Record<string, { event: string; input: object }> = {
  work: { event: 'UserPromptSubmit', input: { prompt: 'fake prompt words' } },
  finish: { event: 'Stop', input: {} },
  'busy-finish': { event: 'Stop', input: { background_tasks: [{ status: 'running' }] } },
  crash: { event: 'StopFailure', input: { error: 'rate_limit', last_assistant_message: 'fake failure words' } },
};

type Call = { id: string; fields: Record<string, unknown> };
const asking: Call[] = [];
let calls = 0;

const subagent = { agent_id: 'fake-subagent-1', agent_type: 'fake-helper' };
const bashInput = { command: 'fake command words', description: 'Fake command' };
const questionInput = {
  questions: [
    {
      question: 'Which color?',
      header: 'Color',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'warm' },
        { label: 'Blue', description: 'cool' },
      ],
    },
  ],
};

async function askCall(fields: Record<string, unknown>): Promise<void> {
  const call = { id: `fake-call-${++calls}`, fields };
  asking.push(call);
  await runPrimum(['hook', agent, 'PreToolUse'], JSON.stringify({ ...fields, tool_use_id: call.id }));
  const ran = await runPrimum(['hook', agent, 'PermissionRequest'], JSON.stringify({ ...fields, permission_suggestions: [] }));
  const decision = decisionOf(ran.output);
  say(`fake agent hook PermissionRequest exit ${ran.exitCode} decision ${decision?.behavior ?? 'none'}`);
  if (!asking.includes(call) || !decision) return;
  asking.splice(asking.indexOf(call), 1);
  if (decision.behavior === 'deny') {
    say(`fake agent was told no${decision.message ? `: ${JSON.stringify(decision.message)}` : ''}`);
    return;
  }
  if (decision.answers) say(`fake agent got the answers ${JSON.stringify(decision.answers)}`);
  await endCall(call);
}

async function endCall(call: Call): Promise<void> {
  await runPrimum(['hook', agent, 'PostToolUse'], JSON.stringify({ ...call.fields, tool_use_id: call.id, tool_response: { stdout: 'fake output' } }));
  say(`fake agent ran ${call.id}`);
}

function decisionOf(stdout: string): { behavior: string; message?: string; answers?: unknown } | undefined {
  if (stdout.trim() === '') return undefined;
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { decision: { behavior: string; message?: string; updatedInput?: { answers?: unknown } } } };
  const { behavior, message, updatedInput } = parsed.hookSpecificOutput.decision;
  return { behavior, ...(message === undefined ? {} : { message }), ...(updatedInput?.answers === undefined ? {} : { answers: updatedInput.answers }) };
}

let typed = '';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (data: Buffer) => {
  const text = data.toString('utf8');
  say(`fake agent got ${JSON.stringify(text)}`);
  if (text.startsWith('\x1b')) return;
  typed += text;
  const parts = typed.split(/[\r\n]/);
  typed = parts.pop() ?? '';
  for (const line of parts) if (line.trim() !== '') void runLine(line.trim());
});

async function runLine(line: string): Promise<void> {
  const [word = '', ...rest] = line.split(/ +/);
  const hook = hooks[word];
  if (hook) {
    const code = await runPrimum(['hook', agent, hook.event], JSON.stringify(hook.input));
    say(`fake agent hook ${hook.event} exit ${code.exitCode}`);
    if (word === 'crash') process.exit(1);
    return;
  }
  if (word === 'ask') {
    await askCall({ tool_name: 'Bash', tool_input: bashInput });
  } else if (word === 'ask-sub') {
    await askCall({ ...subagent, tool_name: 'Bash', tool_input: bashInput });
  } else if (word === 'question') {
    await askCall({ tool_name: 'AskUserQuestion', tool_input: questionInput });
  } else if (word === 'yes') {
    const call = asking.shift();
    if (call) await endCall(call);
  } else if (word === 'die') {
    process.exit(1);
  } else if (word === 'osc') {
    const [state, kind] = rest;
    process.stdout.write(`\x1b]7501;state=${state}${kind ? `:kind=${kind}` : ''}\x1b\\`);
  } else if (word === 'title') {
    process.stdout.write(`\x1b]0;${rest.join(' ')}\x07`);
  } else if (word === 'probe') {
    process.stdout.write('\x1b]7501;?\x1b\\');
  } else if (word === 'token-hash') {
    const token = process.env['PRIMUM_THREAD_TOKEN'] ?? '';
    say(`fake agent token hash ${createHash('sha256').update(token).digest('hex')}`);
  } else if (word === 'run') {
    const ran = await runPrimum(rest, '');
    const output = ran.output.replace(/\r?\n/g, '\r\n');
    process.stdout.write(output);
    say(`fake agent ran primum ${rest.join(' ')}: exit ${ran.exitCode}`);
  } else if (chat && word === 'drift') {
    await block(`${sessionId}-drift`, { kind: 'hologram' });
    say('fake agent sent an unknown block');
  } else if (chat) {
    await answer(line);
  }
}

async function answer(prompt: string): Promise<void> {
  const turn = `${sessionId}-${Date.now()}-${++turns}`;
  await runPrimum(['hook', agent, 'UserPromptSubmit'], JSON.stringify({ prompt }));
  await block(turn, { kind: 'user', text: prompt });
  await block(turn, { kind: 'text', id: `${turn}-reply`, parts: ['fake reply to: ', prompt] });
  await block(turn, { kind: 'command', id: `${turn}-run`, command: 'echo fake', output: 'fake output', failed: false });
  await block(turn, { kind: 'turn-end' });
  await runPrimum(['hook', agent, 'Stop'], '{}');
  say(`fake agent answered ${JSON.stringify(prompt)}`);
}

function block(turn: string, value: object): Promise<unknown> {
  return runPrimum(['hook', agent, 'Block'], JSON.stringify({ turn, block: value }));
}

function runPrimum(args: string[], input: string): Promise<{ output: string; exitCode: number | null }> {
  return new Promise((resolveRun) => {
    const child = spawn('primum', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', (error) => resolveRun({ output: `${error.message}\n`, exitCode: null }));
    child.on('close', (exitCode) => resolveRun({ output, exitCode }));
    child.stdin.end(input);
  });
}

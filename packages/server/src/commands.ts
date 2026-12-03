import type { CommandInfo } from './commands-view.ts';
import type { Call, Deps, Outcome, Parsed } from './outcome.ts';
import {
  parseNoArgs, parseProjectAdd, parseProjectIcon, parseProjectMove, parseProjectPin, parseProjectRename, parseProjectSet,
  projectAdd, projectIcon, projectList, projectMove, projectPin, projectRename, projectSet,
} from './project.ts';
import { projectIcons } from './project-icon.ts';
import {
  parseThreadList, parseThreadNew, parseThreadPin, parseThreadRef, parseThreadRename, stopAll, threadList, threadNew, threadPin,
  threadRename, threadResume, threadStop,
} from './thread.ts';
import { parseSettingsSet, settingsKeyHelp } from './settings.ts';
import { shellOpen } from './shell.ts';
import {
  branchCreate, branchDelete, branchRename, commit, discard, mergeBase, parseBranchCreate, parseBranchDelete, parseBranchRename,
  parseCommit, parseRevert, parseYesThread, push, rebase, revert,
} from './git-steps.ts';
import { parseUndo, undo } from './undo.ts';
import { parseThreadAnswer, threadAnswer } from './thread-answer.ts';
import { parseThreadSend, threadSend } from './thread-send.ts';
import { parseThreadArchive, threadArchive } from './archive.ts';
import { parseProjectRemove, projectRemove } from './project-remove.ts';
import { parsePrCreate, parsePrMerge, prCreate, prMerge, prStatus } from './pull-request.ts';
import { diagnosticsSave, diagnosticsSummary, parseDiagnosticsSave } from './diagnostics.ts';
import { parseUpdateInstall, updateInstall } from './update.ts';
import { parseSignIn, pathAdd, signIn } from './tool-fix.ts';

type Invoke = (args: readonly string[], call: Call, deps: Deps) => Promise<Outcome>;

// Who may run an entry: `anyone`; `own-thread`, where an Agent reaches only its own
// Thread (each such Command finds its Thread through the call); or the `user` only.
export type Reach = 'anyone' | 'own-thread' | 'user';

export type Entry = {
  words: readonly [string, ...string[]];
  usage: string;
  summary: string;
  kind: 'command' | 'read';
  reach: Reach;
  examples?: readonly string[];
  invoke: Invoke;
};

function built<P>(
  parse: (args: readonly string[], call: Call) => Parsed<P>,
  run: (params: P, deps: Deps) => Outcome | Promise<Outcome>,
): Invoke {
  return async (args, call, deps) => {
    const parsed = parse(args, call);
    return parsed.ok ? run(parsed.params, deps) : { result: 'usage', message: parsed.problem };
  };
}

export const commandTable: readonly Entry[] = [
  {
    words: ['project', 'add'],
    usage: 'primum project add <path>',
    summary: 'Add a folder that is already a clone as a Project.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project add .', 'primum project add ../my-repo'],
    invoke: built(parseProjectAdd, projectAdd),
  },
  {
    words: ['project', 'remove'],
    usage: 'primum project remove <project> [--yes] [--discard]',
    summary: 'Remove a Project with its Threads and their history; its Main checkout and branches stay. Live threads ask first.',
    kind: 'command',
    reach: 'user',
    examples: [
      'primum project remove Primum',
      'primum project remove Primum --yes   (archive its Live threads first)',
      'primum project remove Primum --yes --discard   (and discard their uncommitted changes)',
    ],
    invoke: built(parseProjectRemove, projectRemove),
  },
  {
    words: ['project', 'rename'],
    usage: 'primum project rename <project> <name>',
    summary: 'Rename a Project.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project rename Factory Primum', 'primum project rename "shop app" Shop'],
    invoke: built(parseProjectRename, projectRename),
  },
  {
    words: ['project', 'pin'],
    usage: 'primum project pin <project> [--off]',
    summary: 'Pin or unpin a Project in the project bar.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project pin Primum', 'primum project pin Primum --off'],
    invoke: built(parseProjectPin, projectPin),
  },
  {
    words: ['project', 'move'],
    usage: 'primum project move <project> <position>',
    summary: 'Move a Project in the project bar; 1 is the first place, and pinned Projects stay first.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project move Primum 1'],
    invoke: built(parseProjectMove, projectMove),
  },
  {
    words: ['project', 'icon'],
    usage: 'primum project icon <project> <icon>',
    summary: 'Give a Project an icon.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project icon Primum rocket', `Icons: ${projectIcons.join(', ')}`],
    invoke: built(parseProjectIcon, projectIcon),
  },
  {
    words: ['project', 'set'],
    usage: 'primum project set <project> (--setup <command> | --confirm-setup | --ask-outward on|off)',
    summary: 'Set the Setup command of a Project, confirm the suggested one, or say whether outward steps ask first.',
    kind: 'command',
    reach: 'user',
    examples: ['primum project set Primum --setup "npm ci"', 'primum project set Primum --confirm-setup', 'primum project set Primum --setup ""', 'primum project set Primum --ask-outward on'],
    invoke: built(parseProjectSet, projectSet),
  },
  {
    words: ['thread', 'new'],
    usage: 'primum thread new <project> --agent <agent> --title <title> [--base <branch>] [--branch <branch>]',
    summary: 'Start a Thread with an Agent in its own Thread worktree.',
    kind: 'command',
    reach: 'user',
    examples: [
      'primum thread new Primum --agent <agent> --title "Fix the login page"',
      'primum thread new Primum --agent <agent> --title "Release notes" --base release --branch notes',
    ],
    invoke: built(parseThreadNew, threadNew),
  },
  {
    words: ['thread', 'rename'],
    usage: 'primum thread rename [<thread>] <title>',
    summary: 'Rename a Thread.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum thread rename 3 "Fix the login page"', 'primum thread rename "Fix the login page"   (inside a Thread worktree)'],
    invoke: built(parseThreadRename, threadRename),
  },
  {
    words: ['thread', 'pin'],
    usage: 'primum thread pin [<thread>] [--off]',
    summary: 'Pin or unpin a Thread in the sidebar.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum thread pin 3', 'primum thread pin 3 --off'],
    invoke: built(parseThreadPin, threadPin),
  },
  {
    words: ['thread', 'send'],
    usage: 'primum thread send [<thread>] <text>',
    summary: "Write text into a Thread's Agent input.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum thread send 3 "Run the tests again"', 'primum thread send "Also update the README"   (inside a Thread worktree)'],
    invoke: built(parseThreadSend, threadSend),
  },
  {
    words: ['thread', 'answer'],
    usage: 'primum thread answer <thread> (allow | deny [--message <text>] | <option>...) [--card <card>]',
    summary: 'Answer an Approval request or a Question.',
    kind: 'command',
    reach: 'user',
    examples: [
      'primum thread answer 3 allow',
      'primum thread answer 3 deny --message "Use the other file"',
      'primum thread answer 3 2   (the second option)',
      'primum thread answer 3 1,3 2   (two questions; the first takes more than one option)',
    ],
    invoke: built(parseThreadAnswer, threadAnswer),
  },
  {
    words: ['thread', 'stop'],
    usage: 'primum thread stop [<thread>]',
    summary: "Stop a Thread's Agent.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum thread stop 3', 'primum thread stop   (inside a Thread worktree)'],
    invoke: built(parseThreadRef, threadStop),
  },
  {
    words: ['thread', 'resume'],
    usage: 'primum thread resume [<thread>]',
    summary: "Resume a Thread's Agent session.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum thread resume 3'],
    invoke: built(parseThreadRef, threadResume),
  },
  {
    words: ['thread', 'archive'],
    usage: 'primum thread archive [<thread>] [--commit <message> | --discard | --keep]',
    summary: 'Archive a Thread: stop its Agent and remove its Thread worktree; the branch stays. Uncommitted changes ask first.',
    kind: 'command',
    reach: 'own-thread',
    examples: [
      'primum thread archive 3',
      'primum thread archive 3 --commit "Save the last changes"',
      'primum thread archive 3 --discard',
      'primum thread archive 3 --keep   (keep it live)',
    ],
    invoke: built(parseThreadArchive, threadArchive),
  },
  {
    words: ['stop', '--all'],
    usage: 'primum stop --all',
    summary: 'Stop every Agent.',
    kind: 'command',
    reach: 'user',
    examples: ['primum stop --all'],
    invoke: built(parseNoArgs, stopAll),
  },
  {
    words: ['shell', 'open'],
    usage: 'primum shell open [<thread>]',
    summary: 'Open the Thread shell of a Thread: your own shell in its Thread worktree. A Thread has one at most.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum shell open 3'],
    invoke: built(parseThreadRef, shellOpen),
  },
  {
    words: ['branch', 'create'],
    usage: 'primum branch create <project> <name> [--from <branch>]',
    summary: 'Create a local branch, from the default branch unless --from names another.',
    kind: 'command',
    reach: 'user',
    examples: ['primum branch create Primum spike', 'primum branch create Primum hotfix --from release'],
    invoke: built(parseBranchCreate, branchCreate),
  },
  {
    words: ['branch', 'rename'],
    usage: 'primum branch rename <project> <branch> <name>',
    summary: 'Rename a local branch; a branch on the remote keeps its name.',
    kind: 'command',
    reach: 'user',
    examples: ['primum branch rename Primum spike login-spike'],
    invoke: built(parseBranchRename, branchRename),
  },
  {
    words: ['branch', 'delete'],
    usage: 'primum branch delete <project> <branch> [--yes]',
    summary: 'Delete a local branch; with commits on no other branch, it asks first.',
    kind: 'command',
    reach: 'user',
    examples: ['primum branch delete Primum spike', 'primum branch delete Primum spike --yes'],
    invoke: built(parseBranchDelete, branchDelete),
  },
  {
    words: ['commit'],
    usage: 'primum commit [<thread>] --message <text> [--push [--yes]]',
    summary: 'Commit every change of a Thread; nested worktrees and repos stay out. --push pushes it next; a Project that asks before outward steps needs --yes.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum commit 3 --message "Fix the login page"', 'primum commit --message "Fix the login page" --push   (inside a Thread worktree)'],
    invoke: built(parseCommit, commit),
  },
  {
    words: ['push'],
    usage: 'primum push [<thread>] [--yes]',
    summary: "Push a Thread's branch; a Project that asks before outward steps needs --yes.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum push 3', 'primum push 3 --yes'],
    invoke: built(parseYesThread, push),
  },
  {
    words: ['rebase'],
    usage: 'primum rebase [<thread>] [--yes]',
    summary: "Rebase a Thread's branch onto its Base branch; a pushed branch asks first, then pushes with --force-with-lease.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum rebase 3', 'primum rebase 3 --yes'],
    invoke: built(parseYesThread, rebase),
  },
  {
    words: ['merge-base'],
    usage: 'primum merge-base [<thread>]',
    summary: "Merge the Base branch into a Thread's branch.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum merge-base 3'],
    invoke: built(parseThreadRef, mergeBase),
  },
  {
    words: ['revert'],
    usage: 'primum revert <commit> [<thread>]',
    summary: "Revert a commit of a Thread's branch with a new commit.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum revert 1a2b3c4 3'],
    invoke: built(parseRevert, revert),
  },
  {
    words: ['discard'],
    usage: 'primum discard [<thread>] [--yes]',
    summary: 'Discard the uncommitted changes of a Thread; it always asks first.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum discard 3 --yes'],
    invoke: built(parseYesThread, discard),
  },
  {
    words: ['undo'],
    usage: 'primum undo <step>',
    summary: 'Take back the last local git step of a Project; the step prints its number.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum undo 12'],
    invoke: built(parseUndo, undo),
  },
  {
    words: ['pr', 'create'],
    usage: 'primum pr create [<thread>] --title <text> [--body <text>] [--draft] [--yes]',
    summary:
      "Open a pull request for a Thread's branch, pushing it first when the remote misses commits; on a branch with an open pull request it changes the title, body and draft state. A Project that asks before outward steps needs --yes.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum pr create 3 --title "Fix the login page"', 'primum pr create 3 --title "Fix the login page" --body "Closes #12" --draft --yes'],
    invoke: built(parsePrCreate, prCreate),
  },
  {
    words: ['pr', 'status'],
    usage: 'primum pr status [<thread>]',
    summary: "Show the pull request of a Thread's branch with its approvals, checks and merge methods; once it is merged, archive the Thread.",
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum pr status 3'],
    invoke: built(parseThreadRef, prStatus),
  },
  {
    words: ['pr', 'merge'],
    usage: 'primum pr merge [<thread>] [--method merge|squash|rebase] [--yes]',
    summary:
      'Merge the pull request of a Thread with a method the host allows (by default the last one used in the Project), then archive the Thread and delete its local branch. A Project that asks before outward steps needs --yes.',
    kind: 'command',
    reach: 'own-thread',
    examples: ['primum pr merge 3', 'primum pr merge 3 --method squash --yes'],
    invoke: built(parsePrMerge, prMerge),
  },
  {
    words: ['settings', 'set'],
    usage: 'primum settings set <key> <value>',
    summary: 'Change one user setting in settings.json.',
    kind: 'command',
    reach: 'user',
    examples: [...settingsKeyHelp],
    invoke: built(parseSettingsSet, (params, deps) => deps.settings.set(params)),
  },
  {
    words: ['project', 'list'],
    usage: 'primum project list',
    summary: 'List the Projects.',
    kind: 'read',
    reach: 'anyone',
    examples: ['primum project list'],
    invoke: built(parseNoArgs, projectList),
  },
  {
    words: ['thread', 'list'],
    usage: 'primum thread list [<project>]',
    summary: 'List the Threads.',
    kind: 'read',
    reach: 'anyone',
    examples: ['primum thread list', 'primum thread list Primum'],
    invoke: built(parseThreadList, threadList),
  },
  {
    words: ['diagnostics', 'save'],
    usage: 'primum diagnostics save [--crash-dumps]',
    summary: 'Write a Diagnostics bundle to the Downloads folder: the logs of the last 3 days, the versions and settings.json. It sends nothing.',
    kind: 'read',
    reach: 'anyone',
    examples: ['primum diagnostics save', 'primum diagnostics save --crash-dumps   (a crash dump can hold text that was on the screen)'],
    invoke: built(parseDiagnosticsSave, diagnosticsSave),
  },
  {
    words: ['diagnostics', 'summary'],
    usage: 'primum diagnostics summary',
    summary: 'Print the speed and failure numbers of the last 7 days.',
    kind: 'read',
    reach: 'anyone',
    examples: ['primum diagnostics summary'],
    invoke: built(parseNoArgs, diagnosticsSummary),
  },
  {
    words: ['update', 'install'],
    usage: 'primum update install [--when-idle | --stop-agents]',
    summary: 'Download the newer Primum release, check its hash, and install it; Primum starts again. An update that changes the terminal host protocol stops all agents, so it needs --when-idle or --stop-agents.',
    kind: 'command',
    reach: 'user',
    examples: ['primum update install', 'primum update install --when-idle', 'primum update install --stop-agents'],
    invoke: built(parseUpdateInstall, updateInstall),
  },
  {
    words: ['sign-in'],
    usage: 'primum sign-in <tool>',
    summary: "Open a git host CLI's own sign-in in a terminal, which the Tool check shows. A sign-in that runs already starts again.",
    kind: 'command',
    reach: 'user',
    invoke: built(parseSignIn, signIn),
  },
  {
    words: ['path', 'add'],
    usage: 'primum path add',
    summary: "Add the folder of the primum program to your PATH (Windows only), so a terminal you open later finds primum.",
    kind: 'command',
    reach: 'user',
    examples: ['primum path add'],
    invoke: built(parseNoArgs, pathAdd),
  },
  {
    words: ['help'],
    usage: 'primum help [<command>]',
    summary: 'List the Commands, or show the help of one.',
    kind: 'read',
    reach: 'anyone',
    examples: ['primum help', 'primum help project add'],
    invoke: async (args) => {
      if (args.length === 0) return { result: 'ok', text: helpText() };
      const entry = findEntry(args);
      if (!entry || entry.words.length !== args.length) return { result: 'usage', message: `There is no command primum ${args.join(' ')}.` };
      return { result: 'ok', text: entryHelp(entry) };
    },
  },
];

export function findEntry(argv: readonly string[]): Entry | undefined {
  let found: Entry | undefined;
  for (const entry of commandTable) {
    const matches = entry.words.every((word, index) => argv[index] === word);
    if (matches && entry.words.length > (found?.words.length ?? 0)) found = entry;
  }
  return found;
}

export function entriesStartingWith(word: string | undefined): Entry[] {
  return commandTable.filter((entry) => entry.words[0] === word);
}

export function entryName(entry: Entry): string {
  return `primum ${entry.words.join(' ')}`;
}

export function commandList(): CommandInfo[] {
  return commandTable.map((entry) => ({
    words: [...entry.words],
    args: entry.usage.slice(entryName(entry).length).trim(),
    summary: entry.summary,
    kind: entry.kind,
  }));
}

export function helpText(): string {
  const width = Math.max(...commandTable.map((entry) => entryName(entry).length));
  const lines = (kind: Entry['kind']) =>
    commandTable.filter((entry) => entry.kind === kind).map((entry) => `  ${entryName(entry).padEnd(width)}  ${entry.summary}`);
  return [
    'Primum runs coding Agents in Threads and does the git steps for you.',
    '',
    'Commands:',
    ...lines('command'),
    '',
    'Reads (they change nothing):',
    ...lines('read'),
    '',
    'Run `primum <command> --help` for its arguments and examples.',
  ].join('\n');
}

export function entryHelp(entry: Entry): string {
  const lines = [`Usage: ${entry.usage}`, '', entry.summary];
  if (entry.examples) lines.push('', 'Examples:', ...entry.examples.map((example) => `  ${example}`));
  return lines.join('\n');
}

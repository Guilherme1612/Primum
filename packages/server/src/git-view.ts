// What the Git page draws for one Project: `GET /projects/<id>/git`. With `?fetch=1`
// the server first fetches from the remote; that fetch is a read, not a Command.
// git-lanes.ts builds it; the window parses it with `parseGitView`.

export type LaneCommit = { sha: string; short: string; subject: string; pushed: boolean };

export type LaneChange = { code: string; path: string };

export type Lane = {
  branch: string;
  // `base`: the default branch; `thread`: the branch of a Thread; `branch`: any other.
  role: 'base' | 'thread' | 'branch';
  threadId: number | null;
  // What `ahead` and `behind` count against, such as `origin/main`; null when nothing.
  against: string | null;
  ahead: number;
  behind: number;
  pushed: boolean;
  // Newest first: the branch's own commits (the last few, on the default branch).
  commits: LaneCommit[];
  // A Thread's uncommitted changes, and the nested worktrees a commit skips.
  changes: LaneChange[] | null;
  skipped: string[];
};

export type GitView = { projectId: number; remote: string; host: string | null; fetchProblem: string | null; lanes: Lane[] };

const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function parseCommit(value: unknown): LaneCommit | undefined {
  if (!isRecord(value)) return undefined;
  const { sha, short, subject, pushed } = value;
  return isText(sha) && isText(short) && isText(subject) && typeof pushed === 'boolean' ? { sha, short, subject, pushed } : undefined;
}

function parseChange(value: unknown): LaneChange | undefined {
  if (!isRecord(value)) return undefined;
  const { code, path } = value;
  return isText(code) && isText(path) ? { code, path } : undefined;
}

function parseAll<T>(value: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(parse);
  return items.every((item) => item !== undefined) ? (items as T[]) : undefined;
}

function parseLane(value: unknown): Lane | undefined {
  if (!isRecord(value)) return undefined;
  const { branch, role, threadId, against, ahead, behind, pushed, commits, changes, skipped } = value;
  if (!isText(branch) || (role !== 'base' && role !== 'thread' && role !== 'branch')) return undefined;
  if (!(threadId === null || isCount(threadId)) || !(against === null || isText(against))) return undefined;
  if (!isCount(ahead) || !isCount(behind) || typeof pushed !== 'boolean') return undefined;
  const commitList = parseAll(commits, parseCommit);
  const changeList = changes === null ? null : parseAll(changes, parseChange);
  const skippedList = parseAll(skipped, (item) => (isText(item) ? item : undefined));
  if (!commitList || changeList === undefined || !skippedList) return undefined;
  return { branch, role, threadId, against, ahead, behind, pushed, commits: commitList, changes: changeList, skipped: skippedList };
}

export function parseGitView(value: unknown): GitView | undefined {
  if (!isRecord(value)) return undefined;
  const { projectId, remote, host, fetchProblem, lanes } = value;
  if (!isCount(projectId) || !isText(remote) || !(host === null || isText(host)) || !(fetchProblem === null || isText(fetchProblem))) return undefined;
  const laneList = parseAll(lanes, parseLane);
  return laneList ? { projectId, remote, host, fetchProblem, lanes: laneList } : undefined;
}

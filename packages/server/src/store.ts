import { mkdirSync, rmSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { isChatBlock, parseChatBlock, type ChatTurn, type StoredTurn } from './chat.ts';
import { isMergeMethod, type MergeMethod } from './git-host-module.ts';
import { isProjectIcon, type ProjectIcon } from './project-icon.ts';

export type Project = {
  id: number;
  name: string;
  path: string;
  remote: string;
  defaultBranch: string | null;
  pinned: boolean;
  icon: ProjectIcon;
  position: number;
  // The Setup command runs only once the user confirmed it; until then it is a suggestion.
  setupCommand: string | null;
  setupConfirmed: boolean;
  askOutward: boolean;
  lastMergeMethod: MergeMethod | null;
  createdAt: string;
};

export type NewProject = Pick<Project, 'name' | 'path' | 'remote' | 'defaultBranch' | 'setupCommand' | 'askOutward'>;

export type BarSlot = { id: number; pinned: boolean };

// What the user last asked of the Thread's Agent: started (or resumed), or stopped. An
// archived Thread has no Thread worktree and no Agent any more; it is read-only.
export type ThreadState = 'running' | 'stopped' | 'archived';

// Where the Agent is in its turn, as its signals tell; `null` when nothing is known,
// for example before the first prompt or once the Agent is stopped.
export type ThreadStatus = 'working' | 'finished' | 'needs-me';

export type Thread = {
  id: number;
  projectId: number;
  agent: string;
  title: string;
  branch: string;
  baseBranch: string;
  // Fixed when the Thread starts; it never moves.
  worktree: string;
  agentSession: string;
  state: ThreadState;
  status: ThreadStatus | null;
  // The kind of format the Chat view reader did not know; the Thread then shows the
  // Terminal view. `null` while the reader reads (or the module has none).
  readerDrift: string | null;
  // Pinned Threads show first in the sidebar. An archive unpins.
  pinned: boolean;
  createdAt: string;
  archivedAt: string | null;
};

export type NewThread = Omit<Thread, 'id' | 'state' | 'status' | 'readerDrift' | 'pinned' | 'createdAt' | 'archivedAt'> & { tokenHash: string };

export type UndoRecord = { id: number; projectId: number; threadId: number | null; step: string };

export type Store = {
  // In project bar order.
  listProjects(): Project[];
  projectById(id: number): Project | undefined;
  projectByPath(path: string): Project | undefined;
  projectByName(name: string): Project | undefined;
  projectNames(): Set<string>;
  addProject(project: NewProject): Project;
  renameProject(id: number, name: string): void;
  setProjectIcon(id: number, icon: ProjectIcon): void;
  setProjectSetup(id: number, command: string | null, confirmed: boolean): void;
  setProjectAskOutward(id: number, askOutward: boolean): void;
  setProjectLastMergeMethod(id: number, method: MergeMethod): void;
  arrangeProjects(bar: readonly BarSlot[]): void;
  // Oldest first.
  listThreads(): Thread[];
  threadById(id: number): Thread | undefined;
  liveThreadOnBranch(projectId: number, branch: string): Thread | undefined;
  addThread(thread: NewThread): Thread;
  setThreadState(id: number, state: Exclude<ThreadState, 'archived'>): void;
  archiveThread(id: number): void;
  setThreadStatus(id: number, status: ThreadStatus | null): void;
  setThreadTokenHash(id: number, tokenHash: string): void;
  threadByTokenHash(tokenHash: string): Thread | undefined;
  setReaderDrift(id: number, kind: string): void;
  setThreadBranch(id: number, branch: string): void;
  // For an Agent that names its session itself, once it has.
  setThreadAgentSession(id: number, session: string): void;
  renameThread(id: number, title: string): void;
  setThreadPinned(id: number, pinned: boolean): void;
  // Keeps one Undo per Project, the last local step; a new one replaces the old one.
  // Ids never repeat, so an old Undo toast never takes back a newer step.
  saveUndo(projectId: number, threadId: number | null, step: string): number;
  undoById(id: number): UndoRecord | undefined;
  dropUndo(projectId: number): void;
  // A Thread's Chat view turns in order; with `since`, only those changed after it.
  chatTurns(threadId: number, since?: number): StoredTurn[];
  chatTurn(threadId: number, turn: string): StoredTurn | undefined;
  // Saves a turn with a new version. A new turn goes after the others unless a
  // `position` says where.
  saveChatTurn(threadId: number, turn: ChatTurn, position?: number): void;
  chatVersions(): Map<number, number>;
  // Deletes the Project with its Threads, their Chat view turns and its Undo, in one step.
  removeProject(id: number): void;
  close(): void;
};

const migrations: readonly string[] = [
  `CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL UNIQUE,
    remote TEXT NOT NULL,
    default_branch TEXT,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT`,
  `ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
   ALTER TABLE projects ADD COLUMN icon TEXT NOT NULL DEFAULT 'hex';`,
  `ALTER TABLE projects ADD COLUMN setup_command TEXT;
   ALTER TABLE projects ADD COLUMN setup_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (setup_confirmed IN (0, 1));
   CREATE TABLE threads (
     id INTEGER PRIMARY KEY,
     project_id INTEGER NOT NULL REFERENCES projects (id),
     agent TEXT NOT NULL,
     title TEXT NOT NULL,
     branch TEXT NOT NULL,
     base_branch TEXT NOT NULL,
     worktree TEXT NOT NULL UNIQUE,
     agent_session TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at TEXT NOT NULL
   ) STRICT;
   CREATE UNIQUE INDEX threads_one_live_per_branch ON threads (project_id, branch) WHERE state <> 'archived';`,
  `ALTER TABLE threads ADD COLUMN status TEXT CHECK (status IN ('working', 'finished', 'needs-me'));
   ALTER TABLE threads ADD COLUMN token_hash TEXT;
   CREATE UNIQUE INDEX threads_token_hash ON threads (token_hash);`,
  `ALTER TABLE threads ADD COLUMN reader_drift TEXT;
   CREATE TABLE chat_turns (
     thread_id INTEGER NOT NULL REFERENCES threads (id),
     turn TEXT NOT NULL,
     position REAL NOT NULL,
     version INTEGER NOT NULL,
     blocks TEXT NOT NULL,
     PRIMARY KEY (thread_id, turn)
   ) STRICT;
   CREATE INDEX chat_turns_version ON chat_turns (thread_id, version);`,
  `ALTER TABLE projects ADD COLUMN ask_outward INTEGER NOT NULL DEFAULT 0 CHECK (ask_outward IN (0, 1));
   CREATE TABLE undo_steps (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id INTEGER NOT NULL UNIQUE REFERENCES projects (id),
     thread_id INTEGER REFERENCES threads (id),
     step TEXT NOT NULL,
     created_at TEXT NOT NULL
   ) STRICT;`,
  `ALTER TABLE threads ADD COLUMN archived_at TEXT;`,
  `ALTER TABLE projects ADD COLUMN last_merge_method TEXT CHECK (last_merge_method IN ('merge', 'squash', 'rebase'));`,
  `ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));`,
];

// The layout of the store this Primum writes: the number of its migrations.
export const storeLayout = migrations.length;

// The copy of a store of `layout` that a newer Primum keeps before it changes the layout,
// so that an update that fails can put the store back.
export function storeCopyPath(home: string, layout: number): string {
  return join(home, 'updates', `store-layout-${layout}.sqlite`);
}

export function openStore(home: string): Store {
  const db = new DatabaseSync(join(home, 'store.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  migrate(db, home);

  const byPath = db.prepare('SELECT * FROM projects WHERE path = ?');
  const byName = db.prepare('SELECT * FROM projects WHERE name = ?');
  const byId = db.prepare('SELECT * FROM projects WHERE id = ?');
  const all = db.prepare('SELECT * FROM projects ORDER BY position, id');
  const names = db.prepare('SELECT name FROM projects');
  const insert = db.prepare(
    `INSERT INTO projects (name, path, remote, default_branch, setup_command, ask_outward, position, created_at)
     VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM projects), ?)`,
  );
  const rename = db.prepare('UPDATE projects SET name = ? WHERE id = ?');
  const setIcon = db.prepare('UPDATE projects SET icon = ? WHERE id = ?');
  const setSetup = db.prepare('UPDATE projects SET setup_command = ?, setup_confirmed = ? WHERE id = ?');
  const place = db.prepare('UPDATE projects SET position = ?, pinned = ? WHERE id = ?');
  const setAskOutward = db.prepare('UPDATE projects SET ask_outward = ? WHERE id = ?');
  const setLastMergeMethod = db.prepare('UPDATE projects SET last_merge_method = ? WHERE id = ?');

  const allThreads = db.prepare('SELECT * FROM threads ORDER BY id');
  const threadById = db.prepare('SELECT * FROM threads WHERE id = ?');
  const liveOnBranch = db.prepare("SELECT * FROM threads WHERE project_id = ? AND branch = ? AND state <> 'archived'");
  const insertThread = db.prepare(
    `INSERT INTO threads (project_id, agent, title, branch, base_branch, worktree, agent_session, token_hash, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
  );
  const setState = db.prepare('UPDATE threads SET state = ? WHERE id = ?');
  const archive = db.prepare("UPDATE threads SET state = 'archived', status = NULL, pinned = 0, archived_at = ? WHERE id = ?");
  const removeSteps = [
    db.prepare('DELETE FROM chat_turns WHERE thread_id IN (SELECT id FROM threads WHERE project_id = ?)'),
    db.prepare('DELETE FROM undo_steps WHERE project_id = ?'),
    db.prepare('DELETE FROM threads WHERE project_id = ?'),
    db.prepare('DELETE FROM projects WHERE id = ?'),
  ];
  const setStatus = db.prepare('UPDATE threads SET status = ? WHERE id = ?');
  const setTokenHash = db.prepare('UPDATE threads SET token_hash = ? WHERE id = ?');
  const byTokenHash = db.prepare('SELECT * FROM threads WHERE token_hash = ?');
  const setDrift = db.prepare('UPDATE threads SET reader_drift = ? WHERE id = ?');
  const setBranch = db.prepare('UPDATE threads SET branch = ? WHERE id = ?');
  const setAgentSession = db.prepare('UPDATE threads SET agent_session = ? WHERE id = ?');
  const setTitle = db.prepare('UPDATE threads SET title = ? WHERE id = ?');
  const setPinned = db.prepare('UPDATE threads SET pinned = ? WHERE id = ?');

  const dropUndoOf = db.prepare('DELETE FROM undo_steps WHERE project_id = ?');
  const insertUndo = db.prepare('INSERT INTO undo_steps (project_id, thread_id, step, created_at) VALUES (?, ?, ?, ?)');
  const undoById = db.prepare('SELECT * FROM undo_steps WHERE id = ?');

  const turnsSince = db.prepare('SELECT * FROM chat_turns WHERE thread_id = ? AND version > ? ORDER BY position');
  const turnById = db.prepare('SELECT * FROM chat_turns WHERE thread_id = ? AND turn = ?');
  const saveTurn = db.prepare(
    `INSERT INTO chat_turns (thread_id, turn, position, version, blocks)
     VALUES (?, ?, COALESCE(?, (SELECT COALESCE(MAX(position), 0) + 1 FROM chat_turns WHERE thread_id = ?)),
             (SELECT COALESCE(MAX(version), 0) + 1 FROM chat_turns), ?)
     ON CONFLICT (thread_id, turn) DO UPDATE SET blocks = excluded.blocks, version = excluded.version,
       position = COALESCE(?, position)`,
  );
  const versions = db.prepare('SELECT thread_id, MAX(version) AS version FROM chat_turns GROUP BY thread_id');

  const one = (row: Record<string, SQLOutputValue> | undefined) => (row ? toProject(row) : undefined);
  const oneThread = (row: Record<string, SQLOutputValue> | undefined) => (row ? toThread(row) : undefined);

  return {
    listProjects: () => all.all().map(toProject),
    projectById: (id) => one(byId.get(id)),
    projectByPath: (path) => one(byPath.get(path)),
    projectByName: (name) => one(byName.get(name)),
    projectNames: () => new Set(names.all().map((row) => String(row['name']))),
    addProject({ name, path, remote, defaultBranch, setupCommand, askOutward }) {
      const { lastInsertRowid } = insert.run(name, path, remote, defaultBranch, setupCommand, askOutward ? 1 : 0, new Date().toISOString());
      const project = one(byId.get(lastInsertRowid));
      if (!project) throw new Error('The store lost the project it just added.');
      return project;
    },
    renameProject(id, name) {
      rename.run(name, id);
    },
    setProjectIcon(id, icon) {
      setIcon.run(icon, id);
    },
    setProjectSetup(id, command, confirmed) {
      setSetup.run(command, confirmed ? 1 : 0, id);
    },
    setProjectAskOutward(id, askOutward) {
      setAskOutward.run(askOutward ? 1 : 0, id);
    },
    setProjectLastMergeMethod(id, method) {
      setLastMergeMethod.run(method, id);
    },
    arrangeProjects(bar) {
      db.exec('BEGIN');
      try {
        for (const [position, { id, pinned }] of bar.entries()) place.run(position, pinned ? 1 : 0, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    listThreads: () => allThreads.all().map(toThread),
    threadById: (id) => oneThread(threadById.get(id)),
    liveThreadOnBranch: (projectId, branch) => oneThread(liveOnBranch.get(projectId, branch)),
    addThread({ projectId, agent, title, branch, baseBranch, worktree, agentSession, tokenHash }) {
      const { lastInsertRowid } = insertThread.run(
        projectId, agent, title, branch, baseBranch, worktree, agentSession, tokenHash, new Date().toISOString(),
      );
      const thread = oneThread(threadById.get(lastInsertRowid));
      if (!thread) throw new Error('The store lost the thread it just added.');
      return thread;
    },
    setThreadState(id, state) {
      setState.run(state, id);
    },
    archiveThread(id) {
      archive.run(new Date().toISOString(), id);
    },
    setThreadStatus(id, status) {
      setStatus.run(status, id);
    },
    setThreadTokenHash(id, tokenHash) {
      setTokenHash.run(tokenHash, id);
    },
    threadByTokenHash: (tokenHash) => oneThread(byTokenHash.get(tokenHash)),
    setReaderDrift(id, kind) {
      setDrift.run(kind, id);
    },
    setThreadBranch(id, branch) {
      setBranch.run(branch, id);
    },
    setThreadAgentSession(id, session) {
      setAgentSession.run(session, id);
    },
    renameThread(id, title) {
      setTitle.run(title, id);
    },
    setThreadPinned(id, pinned) {
      setPinned.run(pinned ? 1 : 0, id);
    },
    saveUndo(projectId, threadId, step) {
      db.exec('BEGIN');
      try {
        dropUndoOf.run(projectId);
        const { lastInsertRowid } = insertUndo.run(projectId, threadId, step, new Date().toISOString());
        db.exec('COMMIT');
        return Number(lastInsertRowid);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    undoById(id) {
      const row = undoById.get(id);
      if (!row) return undefined;
      const { project_id, thread_id, step } = row;
      if (typeof project_id !== 'number' || (typeof thread_id !== 'number' && thread_id !== null) || typeof step !== 'string') {
        throw new Error('The store holds an undo row of the wrong shape.');
      }
      return { id, projectId: project_id, threadId: thread_id, step };
    },
    dropUndo(projectId) {
      dropUndoOf.run(projectId);
    },
    chatTurns: (threadId, since = 0) => turnsSince.all(threadId, since).map(toTurn),
    chatTurn(threadId, turn) {
      const row = turnById.get(threadId, turn);
      return row ? toTurn(row) : undefined;
    },
    saveChatTurn(threadId, { id, blocks }, position) {
      saveTurn.run(threadId, id, position ?? null, threadId, JSON.stringify(blocks), position ?? null);
    },
    chatVersions: () => new Map(versions.all().map((row) => [Number(row['thread_id']), Number(row['version'])])),
    removeProject(id) {
      db.exec('BEGIN');
      try {
        for (const step of removeSteps) step.run(id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}

function migrate(db: DatabaseSync, home: string): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.['user_version'] ?? 0);
  if (version > 0 && version < migrations.length) {
    const copy = storeCopyPath(home, version);
    mkdirSync(dirname(copy), { recursive: true });
    rmSync(copy, { force: true });
    db.prepare('VACUUM INTO ?').run(copy);
  }
  for (const [index, step] of migrations.entries()) {
    if (index < version) continue;
    db.exec('BEGIN');
    try {
      db.exec(step);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function toProject(row: Record<string, SQLOutputValue>): Project {
  const { id, name, path, remote, default_branch, pinned, icon, position, setup_command, setup_confirmed, ask_outward, last_merge_method, created_at } = row;
  if (
    typeof id !== 'number' ||
    typeof name !== 'string' ||
    typeof path !== 'string' ||
    typeof remote !== 'string' ||
    (typeof default_branch !== 'string' && default_branch !== null) ||
    (pinned !== 0 && pinned !== 1) ||
    typeof icon !== 'string' ||
    !isProjectIcon(icon) ||
    typeof position !== 'number' ||
    (typeof setup_command !== 'string' && setup_command !== null) ||
    (setup_confirmed !== 0 && setup_confirmed !== 1) ||
    (ask_outward !== 0 && ask_outward !== 1) ||
    (last_merge_method !== null && !isMergeMethod(last_merge_method)) ||
    typeof created_at !== 'string'
  ) {
    throw new Error('The store holds a project row of the wrong shape.');
  }
  return {
    id,
    name,
    path,
    remote,
    defaultBranch: default_branch,
    pinned: pinned === 1,
    icon,
    position,
    setupCommand: setup_command,
    setupConfirmed: setup_confirmed === 1,
    askOutward: ask_outward === 1,
    lastMergeMethod: last_merge_method,
    createdAt: created_at,
  };
}

function toThread(row: Record<string, SQLOutputValue>): Thread {
  const { id, project_id, agent, title, branch, base_branch, worktree, agent_session, state, status, reader_drift, pinned, created_at, archived_at } = row;
  if (
    typeof id !== 'number' ||
    typeof project_id !== 'number' ||
    typeof agent !== 'string' ||
    typeof title !== 'string' ||
    typeof branch !== 'string' ||
    typeof base_branch !== 'string' ||
    typeof worktree !== 'string' ||
    typeof agent_session !== 'string' ||
    (state !== 'running' && state !== 'stopped' && state !== 'archived') ||
    (status !== null && status !== 'working' && status !== 'finished' && status !== 'needs-me') ||
    (typeof reader_drift !== 'string' && reader_drift !== null) ||
    (pinned !== 0 && pinned !== 1) ||
    typeof created_at !== 'string' ||
    (typeof archived_at !== 'string' && archived_at !== null)
  ) {
    throw new Error('The store holds a thread row of the wrong shape.');
  }
  return {
    id,
    projectId: project_id,
    agent,
    title,
    branch,
    baseBranch: base_branch,
    worktree,
    agentSession: agent_session,
    state,
    status,
    readerDrift: reader_drift,
    pinned: pinned === 1,
    createdAt: created_at,
    archivedAt: archived_at,
  };
}

function toTurn(row: Record<string, SQLOutputValue>): StoredTurn {
  const { turn, position, version, blocks } = row;
  const parsed: unknown = typeof blocks === 'string' ? JSON.parse(blocks) : undefined;
  const known = Array.isArray(parsed) ? parsed.map(parseChatBlock) : [];
  if (typeof turn !== 'string' || typeof position !== 'number' || typeof version !== 'number' || !Array.isArray(parsed) || !known.every(isChatBlock)) {
    throw new Error('The store holds a chat turn of the wrong shape.');
  }
  return { id: turn, position, version, blocks: known };
}

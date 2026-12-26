/**
 * Each entry moves the database up one version. Never edit an entry that has been released; add
 * another one. Times are integer milliseconds.
 */
export const migrations: readonly string[] = [
  `
  CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project_path TEXT NOT NULL,
    goal TEXT NOT NULL,
    paused_reason TEXT,
    turn_limit INTEGER NOT NULL DEFAULT 40,
    message_limit INTEGER NOT NULL DEFAULT 6,
    turn_timeout_ms INTEGER NOT NULL DEFAULT 1200000,
    turns_used INTEGER NOT NULL DEFAULT 0,
    messages_without_progress INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    name TEXT NOT NULL COLLATE NOCASE,
    platform TEXT NOT NULL,
    roles TEXT NOT NULL, -- JSON array, never empty
    mode TEXT NOT NULL CHECK (mode IN ('hub', 'joined')),
    status TEXT NOT NULL DEFAULT 'idle',
    status_reason TEXT,
    failed_turns INTEGER NOT NULL DEFAULT 0,
    session_id TEXT,
    worktree_path TEXT,
    token_hash TEXT UNIQUE,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (room_id, name)
  ) STRICT;

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'planning', 'ready', 'in_progress', 'review', 'testing', 'done', 'blocked')),
    depends_on TEXT NOT NULL DEFAULT '[]', -- JSON array of task ids
    lease INTEGER NOT NULL DEFAULT 0, -- rises on every claim, never resets
    holder_id TEXT REFERENCES agents (id),
    lease_expires_at INTEGER,
    plan TEXT,
    planner_id TEXT REFERENCES agents (id), -- wrote the plan, and hears why a task is returned
    builder_id TEXT REFERENCES agents (id), -- receives requested changes
    commit_sha TEXT,
    summary TEXT,
    notes TEXT,
    blocked_reason TEXT,
    merged_at INTEGER,
    created_by TEXT NOT NULL, -- 'user' or an agent id
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX tasks_by_room ON tasks (room_id, status);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    sender TEXT NOT NULL, -- 'user', 'hub' or an agent id
    recipient TEXT NOT NULL, -- 'all', 'user' or an agent id
    text TEXT NOT NULL,
    task_id TEXT REFERENCES tasks (id),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX messages_by_room ON messages (room_id, id);

  CREATE TABLE deliveries (
    agent_id TEXT NOT NULL REFERENCES agents (id),
    message_id INTEGER NOT NULL REFERENCES messages (id),
    acked_at INTEGER,
    PRIMARY KEY (agent_id, message_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX deliveries_pending ON deliveries (agent_id, message_id) WHERE acked_at IS NULL;

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    background INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1)),
    status TEXT NOT NULL,
    exit_code INTEGER,
    output_bytes INTEGER NOT NULL DEFAULT 0,
    output_truncated INTEGER NOT NULL DEFAULT 0 CHECK (output_truncated IN (0, 1)),
    pid INTEGER,
    pid_started_at INTEGER,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER
  ) STRICT;
  CREATE INDEX runs_by_room ON runs (room_id, created_at);

  CREATE TABLE run_output (
    run_id TEXT NOT NULL REFERENCES runs (id),
    start INTEGER NOT NULL, -- byte offset of this part in the whole output
    data BLOB NOT NULL, -- UTF-8, never ending inside a character
    PRIMARY KEY (run_id, start)
  ) STRICT;

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    run_id TEXT NOT NULL UNIQUE REFERENCES runs (id),
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  ) STRICT;
  CREATE INDEX approvals_pending ON approvals (room_id) WHERE status = 'pending';

  CREATE TABLE allowed_commands (
    project_path TEXT NOT NULL,
    command TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_path, command)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    status TEXT NOT NULL,
    message_through INTEGER REFERENCES messages (id), -- last message included in the prompt
    error TEXT,
    pid INTEGER,
    pid_started_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  ) STRICT;
  CREATE INDEX turns_by_agent ON turns (agent_id, started_at);

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    type TEXT NOT NULL,
    at INTEGER NOT NULL,
    data TEXT NOT NULL -- JSON object
  ) STRICT;
  CREATE INDEX events_by_room ON events (room_id, seq);
  `,
];

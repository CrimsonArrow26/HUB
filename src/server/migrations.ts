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
    model TEXT,
    effort TEXT,
    level TEXT NOT NULL DEFAULT 'standard' CHECK (level IN ('light', 'standard', 'strong')),
    last_task_at INTEGER,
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
      CHECK (status IN ('open', 'planning', 'ready', 'in_progress', 'review', 'testing', 'done', 'blocked', 'cancelled')),
    depends_on TEXT NOT NULL DEFAULT '[]', -- JSON array of task ids
    size TEXT CHECK (size IN ('light', 'standard', 'major')),
    part_of TEXT REFERENCES tasks (id), -- the task whose plan was split
    assigned_to TEXT REFERENCES agents (id), -- the only agent that can claim the current stage
    assign_reason TEXT, -- why this agent, or why nobody
    assigned_by_owner INTEGER NOT NULL DEFAULT 0 CHECK (assigned_by_owner IN (0, 1)),
    assigned_at INTEGER,
    offered_at INTEGER, -- when that agent was told
    passed_over TEXT NOT NULL DEFAULT '[]', -- JSON array of agent ids that didn't claim in time
    changes_requested INTEGER NOT NULL DEFAULT 0 CHECK (changes_requested IN (0, 1)),
    send_backs INTEGER NOT NULL DEFAULT 0,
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

  CREATE TABLE owner_notices ( -- what the owner has been told, so it is said once
    room_id TEXT NOT NULL REFERENCES rooms (id),
    situation TEXT NOT NULL,
    PRIMARY KEY (room_id, situation)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE helper_questions ( -- asked with hub_ask_helper; a later message back is the answer
    message_id INTEGER PRIMARY KEY REFERENCES messages (id),
    asker_id TEXT NOT NULL REFERENCES agents (id),
    helper_id TEXT NOT NULL REFERENCES agents (id),
    asked_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    background INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1)),
    task_id TEXT REFERENCES tasks (id), -- the task whose folder turn it needs; null if it only reads
    tell_agent INTEGER NOT NULL DEFAULT 0 CHECK (tell_agent IN (0, 1)), -- 1 until the agent has heard how it ended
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
    run_id TEXT UNIQUE REFERENCES runs (id), -- null if the agent asked to do it with its own tools
    agent_id TEXT REFERENCES agents (id), -- only without a run, like the next two
    task_id TEXT REFERENCES tasks (id),
    title TEXT, -- what the agent calls it, if it didn't say which command it would run
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
    note TEXT, -- the owner's reason, or why it is waiting or didn't run
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    CHECK ((run_id IS NULL) <> (agent_id IS NULL))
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

  CREATE TABLE notes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    project_path TEXT NOT NULL, -- the key of note_files
    file TEXT NOT NULL CHECK (file IN ('plan', 'decisions', 'risks', 'questions', 'findings', 'progress')),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    agent_name TEXT NOT NULL,
    agent_roles TEXT NOT NULL, -- JSON array, as they were then
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    task_id TEXT REFERENCES tasks (id),
    created_at INTEGER NOT NULL,
    in_file INTEGER NOT NULL DEFAULT 0 CHECK (in_file IN (0, 1))
  ) STRICT;
  CREATE INDEX notes_by_room ON notes (room_id, file, seq);
  CREATE INDEX notes_waiting ON notes (project_path, file, seq) WHERE in_file = 0;

  CREATE TABLE note_files (
    project_path TEXT NOT NULL,
    file TEXT NOT NULL,
    digest TEXT, -- the contents after the hub's last entry; anything else means an outside change
    problem TEXT, -- why entries can't be written; the owner has been told
    PRIMARY KEY (project_path, file)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE usage ( -- one row per limit of an account
    platform TEXT NOT NULL,
    label TEXT NOT NULL,
    used_percent REAL NOT NULL,
    resets_at INTEGER,
    reported_at INTEGER NOT NULL,
    limited_until INTEGER, -- set while the limit stops every agent of the platform
    warned INTEGER NOT NULL DEFAULT 0 CHECK (warned IN (0, 1)),
    PRIMARY KEY (platform, label)
  ) STRICT;

  CREATE TABLE agent_usage ( -- an agent's own session
    agent_id TEXT PRIMARY KEY REFERENCES agents (id),
    context_used INTEGER,
    context_size INTEGER,
    cost TEXT
  ) STRICT;

  CREATE TABLE folders ( -- a room's checkout; the row stays when the room is closed
    room_id TEXT PRIMARY KEY REFERENCES rooms (id),
    status TEXT NOT NULL CHECK (status IN ('opening', 'open', 'closed')),
    root TEXT NOT NULL, -- the checkout's top folder
    root_key TEXT NOT NULL, -- the same in lower case, however the owner wrote the path
    prefix TEXT NOT NULL, -- the project folder inside root, such as 'apps/shop/', or ''
    git_dir TEXT NOT NULL,
    common_dir TEXT NOT NULL,
    branch TEXT NOT NULL,
    start_branch TEXT NOT NULL,
    last_commit TEXT NOT NULL, -- where the last turn left the branch
    pending TEXT, -- JSON: commits made but perhaps not on their branch yet
    index_stale INTEGER NOT NULL DEFAULT 0 CHECK (index_stale IN (0, 1)),
    paused_for TEXT -- the reason, if the room was paused because of the folder
  ) STRICT;
  CREATE UNIQUE INDEX folders_active ON folders (root_key) WHERE status <> 'closed';

  CREATE TABLE folder_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- the order of asking
    room_id TEXT NOT NULL REFERENCES rooms (id),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    status TEXT NOT NULL CHECK (status IN ('waiting', 'left', 'active', 'closing', 'ended')),
    turn INTEGER UNIQUE, -- null until it starts, then higher than every turn before it
    passed_over INTEGER NOT NULL DEFAULT 0,
    base_commit TEXT,
    commit_sha TEXT, -- null if nothing changed
    summary TEXT,
    asked_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX folder_turns_holder ON folder_turns (room_id) WHERE status IN ('active', 'closing');
  CREATE UNIQUE INDEX folder_turns_waiting ON folder_turns (room_id, agent_id) WHERE status = 'waiting';
  CREATE INDEX folder_turns_by_task ON folder_turns (task_id, turn);

  CREATE TABLE agent_checks ( -- the last check of each kind of agent, by definition id
    definition_id TEXT PRIMARY KEY,
    digest TEXT NOT NULL, -- of the definition; the label ends when it, the path or the version changes
    path TEXT NOT NULL,
    version TEXT NOT NULL,
    label TEXT NOT NULL CHECK (label IN ('hub_controlled', 'asks_first', 'own_permissions')),
    reason TEXT NOT NULL,
    steps TEXT NOT NULL, -- JSON array
    model TEXT,
    checked_at INTEGER NOT NULL,
    left_behind TEXT -- the throwaway folder, if it could not be deleted
  ) STRICT;

  CREATE TABLE agent_confirmations ( -- the owner accepted Own permissions for exactly this
    definition_id TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    path TEXT NOT NULL,
    version TEXT NOT NULL,
    confirmed_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    type TEXT NOT NULL,
    at INTEGER NOT NULL,
    data TEXT NOT NULL -- JSON object
  ) STRICT;
  CREATE INDEX events_by_room ON events (room_id, seq);
  `,
  `
  CREATE TABLE processes ( -- agent and command programs that run now; what a crash leaves is stopped at the next start
    pid INTEGER NOT NULL,
    started_from INTEGER NOT NULL, -- the real clock just before and after it was created
    started_to INTEGER NOT NULL,
    seen_at INTEGER NOT NULL -- when it was last known to run
  ) STRICT;
  `,
  `
  CREATE TABLE hook_changes ( -- changes an agent made to files that can start programs, taken out until the owner decides
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms (id),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    turn INTEGER NOT NULL,
    files TEXT NOT NULL, -- JSON
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'keeping', 'kept', 'discarded', 'failed')),
    note TEXT,
    commit_sha TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  ) STRICT;
  CREATE INDEX hook_changes_open ON hook_changes (room_id) WHERE status IN ('pending', 'keeping');
  `,
  `
  -- An agent can have the folder only to answer a message, without a task.
  ALTER TABLE folder_turns ALTER COLUMN task_id DROP NOT NULL;
  ALTER TABLE hook_changes ALTER COLUMN task_id DROP NOT NULL;
  -- For an agent chosen to answer a message to the whole room, how many were chosen. Otherwise 0.
  ALTER TABLE deliveries ADD COLUMN wakes INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- The name of an agent the owner removed. Its row stays for the history, and its own name becomes one nobody can type.
  ALTER TABLE agents ADD COLUMN removed_as TEXT;
  -- Agents nobody chose a model for get one that fits each task. Their level becomes the strongest they may use.
  UPDATE agents SET model = 'auto', level = CASE platform WHEN 'antigravity' THEN 'standard' ELSE 'strong' END
  WHERE mode = 'hub' AND model IS NULL AND level = 'standard' AND platform IN ('claude', 'codex', 'antigravity');
  `,
  `
  -- Antigravity conversations that began without the folder can never write files, so each agent starts a new one.
  UPDATE agents SET session_id = NULL WHERE mode = 'hub' AND platform = 'antigravity';
  `,
];

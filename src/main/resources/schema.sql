PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('hall','direction')), color TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, login TEXT UNIQUE, password_hash TEXT, roles TEXT NOT NULL DEFAULT '[]', tag_ids TEXT NOT NULL DEFAULT '[]', home_hall_id INTEGER REFERENCES tags(id), manager_id INTEGER REFERENCES users(id), available INTEGER NOT NULL DEFAULT 1, telegram_id INTEGER UNIQUE, chat_id INTEGER, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_groups (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL REFERENCES task_groups(id), title TEXT NOT NULL, description TEXT NOT NULL, author_id INTEGER NOT NULL REFERENCES users(id), hall_id INTEGER REFERENCES tags(id), tag_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL CHECK(status IN ('queued','in_progress','done','cancelled')), claimed_by INTEGER REFERENCES users(id), assigned_by INTEGER REFERENCES users(id), generation INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal', needs_strong_volunteers INTEGER NOT NULL DEFAULT 0, volunteer_target TEXT NOT NULL DEFAULT '', text_version INTEGER NOT NULL DEFAULT 1, CHECK(claimed_by IS NULL OR assigned_by IS NULL));
    CREATE TABLE IF NOT EXISTS assignments (task_id INTEGER NOT NULL REFERENCES tasks(id), volunteer_id INTEGER NOT NULL REFERENCES users(id), accepted_at TEXT, PRIMARY KEY(task_id,volunteer_id));
    CREATE TABLE IF NOT EXISTS personal_tags (id INTEGER PRIMARY KEY, manager_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, UNIQUE(manager_id,name));
    CREATE TABLE IF NOT EXISTS volunteer_personal_tags (volunteer_id INTEGER NOT NULL REFERENCES users(id), personal_tag_id INTEGER NOT NULL REFERENCES personal_tags(id), PRIMARY KEY(volunteer_id,personal_tag_id));
    CREATE TABLE IF NOT EXISTS questions (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), asked_by INTEGER NOT NULL REFERENCES users(id), controller_id INTEGER NOT NULL REFERENCES users(id), source TEXT NOT NULL CHECK(source IN ('web','volunteer')), forwarded INTEGER NOT NULL DEFAULT 0, tag_ids TEXT NOT NULL DEFAULT '[]', blocking INTEGER NOT NULL DEFAULT 0, urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal','urgent')), state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','answered','closed')), resolution_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS question_messages (id INTEGER PRIMARY KEY, question_id INTEGER NOT NULL REFERENCES questions(id), author_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), question_id INTEGER REFERENCES questions(id), event_key TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,event_key));
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), actor_id INTEGER NOT NULL REFERENCES users(id), event TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_updates (update_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_state (user_id INTEGER PRIMARY KEY REFERENCES users(id), task_id INTEGER, generation INTEGER);
    CREATE TABLE IF NOT EXISTS telegram_task_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
        description TEXT NOT NULL, selected TEXT NOT NULL DEFAULT '[]', page INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1, message_id INTEGER, task_id INTEGER REFERENCES tasks(id),
        cancelled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS link_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE IF NOT EXISTS telegram_task_cards (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), user_id INTEGER NOT NULL REFERENCES users(id), generation INTEGER NOT NULL, scope TEXT NOT NULL, message_id INTEGER NOT NULL, UNIQUE(task_id,user_id,generation,scope));
    CREATE TABLE IF NOT EXISTS shemplo_updates (scope TEXT NOT NULL, update_id INTEGER NOT NULL, response TEXT NOT NULL, PRIMARY KEY(scope,update_id));
    CREATE TABLE IF NOT EXISTS telegram_question_messages (chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, question_id INTEGER NOT NULL REFERENCES questions(id), PRIMARY KEY(chat_id,message_id));
    CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, user_id INTEGER REFERENCES users(id), task_id INTEGER REFERENCES tasks(id), payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY,value TEXT);
    CREATE INDEX IF NOT EXISTS assignments_volunteer ON assignments(volunteer_id);
    CREATE INDEX IF NOT EXISTS tasks_hall_status ON tasks(hall_id,status);
    CREATE INDEX IF NOT EXISTS questions_task_state ON questions(task_id,state);
    CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status,next_attempt);
    CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id,id);
    PRAGMA user_version = 1;
CREATE TABLE IF NOT EXISTS request_keys (user_id INTEGER NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id,request_key));
CREATE INDEX IF NOT EXISTS questions_active_board ON questions(state,blocking,task_id) WHERE state IN ('open','answered');
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_author ON tasks(author_id);

CREATE INDEX IF NOT EXISTS question_messages_question ON question_messages(question_id);
CREATE INDEX IF NOT EXISTS questions_asker ON questions(asked_by);
CREATE INDEX IF NOT EXISTS questions_controller ON questions(controller_id);
CREATE INDEX IF NOT EXISTS tasks_group_hall ON tasks(group_id,hall_id);
CREATE INDEX IF NOT EXISTS audit_task ON audit(task_id);
CREATE INDEX IF NOT EXISTS outbox_user_status ON outbox(user_id,status);

CREATE TABLE IF NOT EXISTS neerc_volunteers (
    external_id INTEGER PRIMARY KEY CHECK(external_id > 0),
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS work_teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    owner_id INTEGER REFERENCES users(id),
    version INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 100
);
-- The reservation survives deletion of a team so old task numbers keep their meaning.
CREATE TABLE IF NOT EXISTS task_team_keys (
    team_id INTEGER PRIMARY KEY,
    prefix TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS work_team_tasks (
    team_id INTEGER NOT NULL REFERENCES work_teams(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    curated INTEGER NOT NULL DEFAULT 1 CHECK(curated IN (0,1)),
    closed_generation INTEGER,
    PRIMARY KEY(team_id,task_id)
);
CREATE TABLE IF NOT EXISTS work_team_members (
    team_id INTEGER NOT NULL REFERENCES work_teams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(team_id,user_id)
);
CREATE INDEX IF NOT EXISTS work_team_members_user ON work_team_members(user_id,team_id);
CREATE INDEX IF NOT EXISTS work_team_tasks_by_task ON work_team_tasks(task_id,team_id);
CREATE TABLE IF NOT EXISTS team_intake (
    task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    round INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS team_intake_reviews (
    task_id INTEGER NOT NULL REFERENCES team_intake(task_id) ON DELETE CASCADE,
    manager_id INTEGER NOT NULL REFERENCES users(id),
    decision TEXT NOT NULL CHECK(decision IN ('take','reject')),
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(task_id,manager_id)
);

CREATE TABLE IF NOT EXISTS team_intake_claims (
    task_id INTEGER NOT NULL,
    manager_id INTEGER NOT NULL,
    team_id INTEGER NOT NULL REFERENCES work_teams(id) ON DELETE CASCADE,
    PRIMARY KEY(task_id,manager_id,team_id),
    FOREIGN KEY(task_id,manager_id) REFERENCES team_intake_reviews(task_id,manager_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS team_intake_claims_team ON team_intake_claims(team_id,task_id,manager_id);
CREATE TABLE IF NOT EXISTS team_intake_history (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    manager_id INTEGER NOT NULL REFERENCES users(id),
    previous_decision TEXT,
    decision TEXT NOT NULL,
    previous_team_ids TEXT,
    team_ids TEXT NOT NULL,
    review_version TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_watchers (
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(task_id,user_id)
);

CREATE TABLE IF NOT EXISTS question_watchers (
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(question_id,user_id)
);

CREATE INDEX IF NOT EXISTS task_watchers_by_user ON task_watchers(user_id,task_id);

CREATE INDEX IF NOT EXISTS outbox_failed_task_changes ON outbox(user_id,task_id,id)
    WHERE kind='task_change' AND status='failed';

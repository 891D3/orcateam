CREATE TABLE projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  repository text NOT NULL,
  phase text NOT NULL DEFAULT 'Planning',
  owner_text text,
  milestone text,
  source text NOT NULL DEFAULT 'board',
  import_batch_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE requirements (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'Todo',
  priority text NOT NULL DEFAULT 'Medium',
  owner_text text,
  milestone text,
  acceptance_notes text,
  blocker text,
  source text NOT NULL DEFAULT 'board',
  import_batch_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX requirements_project_id_idx ON requirements(project_id);

CREATE TABLE orca_tasks (
  item_id text PRIMARY KEY,
  title text NOT NULL,
  status text,
  assignee text,
  external_updated_at timestamptz,
  links jsonb NOT NULL DEFAULT '[]'::jsonb,
  project_id text REFERENCES projects(id) ON DELETE SET NULL,
  synced_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orca_tasks_project_id_idx ON orca_tasks(project_id);

CREATE TABLE sync_state (
  name text PRIMARY KEY,
  last_synced_at timestamptz,
  last_error text,
  next_due_at timestamptz
);

CREATE TABLE import_batches (
  id uuid PRIMARY KEY,
  source_hash text NOT NULL,
  source_path text NOT NULL,
  status text NOT NULL,
  report jsonb NOT NULL,
  before_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  imported_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  rolled_back_at timestamptz
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  project_id text,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL,
  before_data jsonb,
  after_data jsonb,
  source text NOT NULL,
  client_ip text NOT NULL,
  user_agent text NOT NULL
);
CREATE INDEX audit_log_project_idx ON audit_log(project_id, occurred_at DESC);

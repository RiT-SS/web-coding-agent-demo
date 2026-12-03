CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '新项目',
  files TEXT NOT NULL DEFAULT '{}',
  turns TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  lock_id TEXT,
  lock_until INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX projects_by_owner ON projects (owner, updated_at DESC);
--> statement-breakpoint
CREATE TABLE project_versions (
  project_id TEXT NOT NULL REFERENCES projects(id),
  revision INTEGER NOT NULL,
  files TEXT NOT NULL,
  PRIMARY KEY (project_id, revision)
);
--> statement-breakpoint
CREATE TRIGGER remember_project_update AFTER UPDATE OF files ON projects
WHEN NEW.files <> OLD.files
BEGIN
  INSERT INTO project_versions (project_id, revision, files) VALUES (NEW.id, NEW.revision, NEW.files);
END;
--> statement-breakpoint
CREATE TABLE model_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  micros INTEGER NOT NULL CHECK (micros >= 0),
  input_tokens INTEGER,
  output_tokens INTEGER
);
--> statement-breakpoint
CREATE INDEX model_attempts_by_owner ON model_attempts (owner);

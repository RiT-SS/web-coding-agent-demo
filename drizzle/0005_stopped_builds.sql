CREATE TABLE stopped_builds (
  project_id TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  stopped_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, request_id)
);
--> statement-breakpoint
ALTER TABLE model_attempts ADD COLUMN request_id TEXT;
--> statement-breakpoint
ALTER TABLE model_attempts ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;

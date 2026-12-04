ALTER TABLE model_attempts ADD COLUMN recorded_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX model_attempts_by_recorded_at ON model_attempts (recorded_at) WHERE project_id IS NOT NULL;

ALTER TABLE model_attempts ADD COLUMN project_id TEXT REFERENCES projects(id);
--> statement-breakpoint
CREATE INDEX model_attempts_by_project ON model_attempts (project_id);
--> statement-breakpoint
INSERT INTO project_versions (project_id, revision, files)
SELECT id, revision, files FROM projects
WHERE files <> '{}' AND NOT EXISTS (
  SELECT 1 FROM project_versions WHERE project_id = projects.id
);
--> statement-breakpoint
CREATE TRIGGER remember_seeded_project AFTER INSERT ON projects
WHEN NEW.files <> '{}'
BEGIN
  INSERT INTO project_versions (project_id, revision, files) VALUES (NEW.id, NEW.revision, NEW.files);
END;

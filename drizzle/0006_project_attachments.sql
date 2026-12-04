CREATE TABLE project_attachments (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id TEXT NOT NULL,
  metadata TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);
--> statement-breakpoint
CREATE TABLE project_attachment_parts (
  project_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, attachment_id, part),
  FOREIGN KEY (project_id, attachment_id) REFERENCES project_attachments(project_id, id)
);

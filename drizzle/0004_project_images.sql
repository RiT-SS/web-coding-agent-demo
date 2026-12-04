CREATE TABLE project_images (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id TEXT NOT NULL,
  credit TEXT NOT NULL,
  data_url TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);

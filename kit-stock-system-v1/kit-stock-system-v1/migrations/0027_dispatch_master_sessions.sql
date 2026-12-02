CREATE TABLE IF NOT EXISTS dispatch_master_sessions (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES app_sessions(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  material_code TEXT NOT NULL,
  delivery_date TEXT NOT NULL,
  delivery_time TEXT NOT NULL,
  fact TEXT NOT NULL
);

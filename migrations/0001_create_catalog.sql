CREATE TABLE IF NOT EXISTS wallpapers (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  page INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wallpapers_timestamp
ON wallpapers(timestamp DESC);

CREATE TABLE IF NOT EXISTS crawl_state (
  id TEXT PRIMARY KEY,
  next_page INTEGER NOT NULL DEFAULT 1,
  last_page INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  next_run_at INTEGER NOT NULL DEFAULT 0,
  crawl_started_at TEXT,
  updated_at TEXT
);

INSERT OR IGNORE INTO crawl_state
  (id, next_page, last_page, status, next_run_at, crawl_started_at)
VALUES
  ('default', 1, NULL, 'running', 0, CURRENT_TIMESTAMP);

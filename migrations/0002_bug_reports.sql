-- Bug reports from players. `meta` is small JSON shown in the list (decks,
-- round, browser); `details` is the bigger JSON read one report at a time
-- (the last messages, the game log, the board, errors the page hit).
CREATE TABLE bug_reports (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  text TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  details TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX bug_reports_by_time ON bug_reports (created_at);
CREATE INDEX bug_reports_by_player ON bug_reports (user_id, created_at);

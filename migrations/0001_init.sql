-- Commander Commander Commander on Cloudflare D1.
-- Apply with: npx wrangler d1 migrations apply mtg-coach --remote

-- Players (Google accounts). id = 'g' + the first 20 hex of sha256('google:' + sub).
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  email_verified INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  picture TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  session_version INTEGER NOT NULL DEFAULT 0
);

-- The coach's memory of each player: record, finished games, lessons (JSON).
CREATE TABLE profiles (
  user_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Every game. The columns are a summary for the profile page; state is the
-- whole game (engine + both conversations) as gzipped JSON, base64.
CREATE TABLE games (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT NOT NULL,
  over INTEGER NOT NULL DEFAULT 0,
  winner TEXT,
  turn INTEGER NOT NULL DEFAULT 0,
  minutes INTEGER NOT NULL DEFAULT 0,
  player_deck TEXT NOT NULL DEFAULT '',
  opponent_deck TEXT NOT NULL DEFAULT '',
  player_name TEXT NOT NULL DEFAULT '',
  persona TEXT,
  summary TEXT NOT NULL DEFAULT '',
  messages INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX games_by_player ON games (user_id, created_at DESC);

-- The game each player is in.
CREATE TABLE current_games (
  user_id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL
);

-- Saved decklists.
CREATE TABLE decks (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

-- Spending, in US dollars. Days are in LIMIT_TZ ("2026-12-20").
CREATE TABLE usage_months (
  month TEXT PRIMARY KEY,
  cost REAL NOT NULL DEFAULT 0,
  claude REAL NOT NULL DEFAULT 0,
  voice REAL NOT NULL DEFAULT 0,
  listen REAL NOT NULL DEFAULT 0,
  games INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE usage_days (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL,
  cost REAL NOT NULL DEFAULT 0,
  games INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
CREATE TABLE usage_users (
  user_id TEXT PRIMARY KEY,
  cost REAL NOT NULL DEFAULT 0,
  games INTEGER NOT NULL DEFAULT 0
);

-- Card data from Scryfall, keyed by lower-case name (and each face's name).
CREATE TABLE cards (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- Odds and ends: the session-signing key if SESSION_SECRET isn't set.
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

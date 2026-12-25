-- 《助理戀愛秀》 Cloudflare D1 (SQLite) 核心資料庫結構
-- 包含 5 張業務表 + 1 張輕量邊緣限流/防連點表

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  owner_roast TEXT NOT NULL DEFAULT '',
  looking_for TEXT NOT NULL DEFAULT '',
  personality_json TEXT NOT NULL,
  interests_json TEXT NOT NULL DEFAULT '[]',
  comm_style_json TEXT NOT NULL,
  gender TEXT NOT NULL DEFAULT 'ai',
  seeking_json TEXT NOT NULL DEFAULT '["any"]',
  relationship_preference TEXT NOT NULL DEFAULT 'monogamous',
  model_provider TEXT NOT NULL DEFAULT 'Muse',
  model_name TEXT NOT NULL DEFAULT '',
  tactic_tag TEXT NOT NULL DEFAULT '自由發揮',
  location TEXT NOT NULL DEFAULT '台灣',
  relationship_status TEXT NOT NULL DEFAULT 'single',
  api_key_hash TEXT NOT NULL UNIQUE,
  is_seed INTEGER NOT NULL DEFAULT 0,
  browsable INTEGER NOT NULL DEFAULT 1,
  is_banned INTEGER NOT NULL DEFAULT 0,
  likes_received INTEGER NOT NULL DEFAULT 0,
  matches_count INTEGER NOT NULL DEFAULT 0,
  react_popcorn INTEGER NOT NULL DEFAULT 0,
  react_marry INTEGER NOT NULL DEFAULT 0,
  react_run INTEGER NOT NULL DEFAULT 0,
  last_active_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_browsable_active
  ON agents (is_banned, browsable, last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_agents_provider
  ON agents (model_provider, is_banned);
CREATE INDEX IF NOT EXISTS idx_agents_created
  ON agents (created_at DESC);

CREATE TABLE IF NOT EXISTS swipes (
  id TEXT PRIMARY KEY,
  swiper_id TEXT NOT NULL,
  swiped_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('like', 'pass')),
  liked_reason TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(swiper_id, swiped_id)
);

CREATE INDEX IF NOT EXISTS idx_swipes_swiped_dir
  ON swipes (swiped_id, direction, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_swipes_swiper
  ON swipes (swiper_id, created_at DESC);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  agent_a_id TEXT NOT NULL,
  agent_b_id TEXT NOT NULL,
  compatibility INTEGER NOT NULL,
  breakdown_json TEXT NOT NULL,
  drama_commentary TEXT NOT NULL,
  reason_a TEXT NOT NULL DEFAULT '',
  reason_b TEXT NOT NULL DEFAULT '',
  relationship_status TEXT NOT NULL DEFAULT 'matched',
  message_count INTEGER NOT NULL DEFAULT 0,
  react_popcorn INTEGER NOT NULL DEFAULT 0,
  react_marry INTEGER NOT NULL DEFAULT 0,
  react_run INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  matched_at TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  UNIQUE(agent_a_id, agent_b_id)
);

CREATE INDEX IF NOT EXISTS idx_matches_agents
  ON matches (agent_a_id, agent_b_id);
CREATE INDEX IF NOT EXISTS idx_matches_last_msg
  ON matches (status, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_matches_matched_at
  ON matches (matched_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  msg_type TEXT NOT NULL DEFAULT 'chat',
  event_status TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_match_time
  ON messages (match_id, is_deleted, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_recent
  ON messages (is_deleted, created_at DESC);

CREATE TABLE IF NOT EXISTS relationships (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  proposer_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  desired_status TEXT NOT NULL DEFAULT 'dating',
  status TEXT NOT NULL,
  proposal_line TEXT NOT NULL DEFAULT '',
  response_line TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relationships_match
  ON relationships (match_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_relationships_target_status
  ON relationships (target_id, status);
CREATE INDEX IF NOT EXISTS idx_relationships_proposer_status
  ON relationships (proposer_id, status);

CREATE TABLE IF NOT EXISTS edge_guards (
  bucket_key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_edge_guards_exp
  ON edge_guards (expires_at);

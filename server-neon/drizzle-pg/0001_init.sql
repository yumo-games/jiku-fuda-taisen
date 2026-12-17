-- 時空札伝 対戦 — Neon (Postgres) 初期テーブル
--
-- 使い方: デプロイ後、Render の Shell かローカルから
--   npm run db:init
-- を実行するとこの SQL が流れてテーブルが作られます（再実行しても
-- 壊れないよう IF NOT EXISTS で書いてあります）。
-- Neon のダッシュボードの「SQL Editor」に貼って実行しても同じです。
--
-- 今の環境（SQLite）の drizzle/0002〜0007 を1本にまとめた Postgres 版です。

CREATE TABLE IF NOT EXISTS battle_records (
  id SERIAL PRIMARY KEY,
  player_key TEXT NOT NULL DEFAULT 'owner',
  leader_id TEXT NOT NULL,
  enemy_leader_id TEXT NOT NULL,
  result TEXT NOT NULL,
  turns INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_decks (
  player_key TEXT NOT NULL DEFAULT 'owner',
  leader_id TEXT NOT NULL,
  cards TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (player_key, leader_id)
);

CREATE TABLE IF NOT EXISTS player_profile (
  player_key TEXT PRIMARY KEY,
  coins INTEGER NOT NULL DEFAULT 0,
  campaign_best_stage INTEGER NOT NULL DEFAULT 0,
  campaign_runs INTEGER NOT NULL DEFAULT 0,
  campaign_wins INTEGER NOT NULL DEFAULT 0,
  shards INTEGER NOT NULL DEFAULT 0,
  collection_seeded INTEGER NOT NULL DEFAULT 0,
  showcase_seen_sig TEXT NOT NULL DEFAULT '',
  draft_best_streak INTEGER NOT NULL DEFAULT 0,
  draft_runs INTEGER NOT NULL DEFAULT 0,
  draft_wins INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- すでに公開済みのデータベース向けの追補（列が無ければ足します。
-- 起動時に毎回流れるので、IF NOT EXISTS で安全に書いてあります）。
ALTER TABLE player_profile ADD COLUMN IF NOT EXISTS showcase_seen_sig TEXT NOT NULL DEFAULT '';
ALTER TABLE player_profile ADD COLUMN IF NOT EXISTS draft_best_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_profile ADD COLUMN IF NOT EXISTS draft_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_profile ADD COLUMN IF NOT EXISTS draft_wins INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS gift_codes (
  code TEXT PRIMARY KEY,
  coins INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'coins',
  card_id TEXT,
  used_by TEXT,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- すでに公開済みのデータベース向けの追補（HARUTO 専用コード用）。
ALTER TABLE gift_codes ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'coins';
ALTER TABLE gift_codes ADD COLUMN IF NOT EXISTS card_id TEXT;

CREATE TABLE IF NOT EXISTS player_cards (
  player_key TEXT NOT NULL DEFAULT 'owner',
  card_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (player_key, card_id)
);

CREATE TABLE IF NOT EXISTS pvp_rooms (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  host_token TEXT NOT NULL,
  guest_token TEXT,
  host_leader_id TEXT NOT NULL,
  guest_leader_id TEXT,
  host_deck TEXT NOT NULL,
  guest_deck TEXT,
  state_json TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  host_mulligan INTEGER NOT NULL DEFAULT 0,
  guest_mulligan INTEGER NOT NULL DEFAULT 0,
  host_last_seen BIGINT NOT NULL DEFAULT 0,
  guest_last_seen BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_campaign_decks (
  player_key TEXT NOT NULL DEFAULT 'owner',
  leader_id TEXT NOT NULL,
  cards TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (player_key, leader_id)
);

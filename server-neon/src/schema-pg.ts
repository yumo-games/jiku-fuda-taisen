// 時空札伝 対戦 — Neon (Postgres) 用スキーマ
//
// 今の環境（Muse）で使っている server/src/schema.ts（SQLite 版）と
// 同じテーブル・同じ列を、Postgres 用（drizzle-orm/pg-core）に
// 置き換えたものです。列の意味は SQLite 版のコメントが正本です。
//
// SQLite 版からの主な置き換え:
//   - sqliteTable → pgTable、text/integer の import 元が pg-core に変わる
//   - 日時列: SQLite 版は integer の timestamp_ms。Postgres 版は
//     timestamp(..., { withTimezone: true }) で持ち、既定値は now()
//   - pvp_rooms の lastSeen 列は「ミリ秒の数値」のまま integer → bigint
//     （mode: "number"）で保持（ハートビート比較のロジックを変えないため）
//   - boolean 的な 0/1 フラグ（collection_seeded, host_mulligan など）は
//     SQLite 版と同じく integer のまま（アクション側の判定を変えないため）

import { bigint, integer, pgTable, primaryKey, serial, text, timestamp } from "drizzle-orm/pg-core";

// 終了した通常対戦1試合につき1行。
export const battleRecords = pgTable("battle_records", {
  id: serial("id").primaryKey(),
  playerKey: text("player_key").notNull().default("owner"),
  leaderId: text("leader_id").notNull(),
  enemyLeaderId: text("enemy_leader_id").notNull(),
  result: text("result", { enum: ["win", "lose"] }).notNull(),
  turns: integer("turns").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// プレイヤー×リーダーごとの通常対戦用デッキ（cards はカードID 24件の JSON 文字列）。
export const playerDecks = pgTable(
  "player_decks",
  {
    playerKey: text("player_key").notNull().default("owner"),
    leaderId: text("leader_id").notNull(),
    cards: text("cards").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.playerKey, t.leaderId] })],
);

// プレイヤーごとのプロフィール（コイン・欠片・キャンペーン記録）。
export const playerProfile = pgTable("player_profile", {
  playerKey: text("player_key").primaryKey(),
  coins: integer("coins").notNull().default(0),
  campaignBestStage: integer("campaign_best_stage").notNull().default(0),
  campaignRuns: integer("campaign_runs").notNull().default(0),
  campaignWins: integer("campaign_wins").notNull().default(0),
  shards: integer("shards").notNull().default(0),
  collectionSeeded: integer("collection_seeded").notNull().default(0),
  // タイトル画面の新カード紹介を、その人がすでに開いた紹介内容の
  // 署名（カードIDをカンマでつないだ文字列）。空文字は未見。
  showcaseSeenSig: text("showcase_seen_sig").notNull().default(""),
  // ドラフト戦の記録（最高連勝・終了した周回数・通算勝利数）。
  // コインは勝った瞬間に recordDraftWin が付与するので、ここは記録だけ。
  draftBestStreak: integer("draft_best_streak").notNull().default(0),
  draftRuns: integer("draft_runs").notNull().default(0),
  draftWins: integer("draft_wins").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// プレイヤー×カードごとの所持枚数（1か2）。
export const playerCards = pgTable(
  "player_cards",
  {
    playerKey: text("player_key").notNull().default("owner"),
    cardId: text("card_id").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.playerKey, t.cardId] })],
);

// 対人戦の部屋。stateJson にゲーム状態の JSON 全体、version は楽観ロック用。
// hostLastSeen / guestLastSeen はミリ秒（Date.now()）の数値のまま保持します。
export const pvpRooms = pgTable("pvp_rooms", {
  id: text("id").primaryKey(),
  code: text("code").notNull(),
  mode: text("mode", { enum: ["code", "random"] }).notNull(),
  status: text("status", { enum: ["waiting", "playing", "finished", "closed"] }).notNull().default("waiting"),
  hostToken: text("host_token").notNull(),
  guestToken: text("guest_token"),
  hostLeaderId: text("host_leader_id").notNull(),
  guestLeaderId: text("guest_leader_id"),
  hostDeck: text("host_deck").notNull(),
  guestDeck: text("guest_deck"),
  stateJson: text("state_json"),
  version: integer("version").notNull().default(0),
  hostMulligan: integer("host_mulligan").notNull().default(0),
  guestMulligan: integer("guest_mulligan").notNull().default(0),
  hostLastSeen: bigint("host_last_seen", { mode: "number" }).notNull().default(0),
  guestLastSeen: bigint("guest_last_seen", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// 管理者が発行したプレゼントコード（全体で1表）。1コードにつき
// 1回だけ、最初に入力したプレイヤーが受け取れます。kind が
// "coins" なら coins 分のコイン、"card" なら cardId のカード1枚
// （世界に1枚だけの HARUTO 専用コード）です。
// usedBy が null の間は未使用です。
export const giftCodes = pgTable("gift_codes", {
  code: text("code").primaryKey(),
  coins: integer("coins").notNull(),
  kind: text("kind", { enum: ["coins", "card"] }).notNull().default("coins"),
  cardId: text("card_id"),
  usedBy: text("used_by"),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// プレイヤー×リーダーごとのキャンペーン用デッキ。
export const playerCampaignDecks = pgTable(
  "player_campaign_decks",
  {
    playerKey: text("player_key").notNull().default("owner"),
    leaderId: text("leader_id").notNull(),
    cards: text("cards").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.playerKey, t.leaderId] })],
);

// Neon に初期テーブルを作る一回きりのスクリプト。
// 実行: npm run build のあと npm run db:init
// （Render の対象サービス →「Shell」タブから実行できます）

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";

const here = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(here, "..", "drizzle-pg", "0001_init.sql"), "utf8");

await pool.query(sql);
console.log("Neon のテーブルを作成しました（battle_records / player_decks / player_profile / player_cards / pvp_rooms / player_campaign_decks）");
await pool.end();

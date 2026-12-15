// Neon (Postgres) への接続。
//
// 接続文字列は環境変数 DATABASE_URL だけで受け取ります
// （Neon のダッシュボードの「Connect」からコピーした
//  postgresql://...?sslmode=require の文字列）。
// コードやリポジトリに接続文字列を直接書くことはありません。
//
// Neon は無料枠でも接続プール（PgBouncer）付きのエンドポイントが
// 使えます。接続文字列のホスト名に "-pooler" が入っているものが
// プール版で、Render のような外部サーバーからはプール版推奨です。

import { drizzle } from "drizzle-orm/node-postgres";
// pg は CommonJS パッケージで、ESM から名前付きで Pool を読み込むと
// Node が「export named 'Pool' が無い」という SyntaxError で起動時に
// 落ちます。デフォルト読み込みしてから取り出してください。
import pg from "pg";
import * as schema from "./schema-pg.js";

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "環境変数 DATABASE_URL が設定されていません。Render の Environment Variables に Neon の接続文字列を設定してください。",
  );
}

export const pool = new Pool({
  connectionString,
  // Neon は SSL 必須。接続文字列側の sslmode=require と合わせて有効化します。
  ssl: { rejectUnauthorized: false },
  // 無料枠＋家族規模なので接続数は小さくて十分です。
  max: 5,
});

export const db = drizzle(pool, { schema });
export type Db = typeof db;

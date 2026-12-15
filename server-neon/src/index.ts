// 時空札伝 対戦 — 公開用サーバー（Render + Neon）の入口（完成版）
//
// 役割は2つです:
//   1. 画面（server-neon/public に置いたビルド済みゲーム一式＋PWA
//      ファイル）を静的配信する
//   2. ゲームの保存・対人戦の API（POST /actions）を受けて Neon に
//      読み書きする（実装は ./handlers.js、今の環境の
//      server/src/actions.ts の全アクションを移植したもの）
//
// レスポンスの形はクライアント（@hatch/space-sdk の
// createActionClient）が期待する形に合わせています:
//   成功: 200 { data: … } / 失敗: 400 { error: "日本語の理由" }
//
// テーブルは起動時に自動で作ります（drizzle-pg/0001_init.sql を
// そのまま実行。IF NOT EXISTS なので再実行しても安全）。
// Render の無料プランには Shell が無いため、手動の初期化コマンドは
// 不要です（npm run db:init も同じ処理で、残してあります）。
//
// プレイヤーの分け方（公開版）:
//   端末ごとに発行するランダムなID（クライアントが localStorage に
//   持ち、リクエストの x-player-token ヘッダで送る。対人戦で使う
//   端末IDと同じもの）から player_key を作ります。
//   管理者だけは、環境変数 ADMIN_TOKEN に設定した合言葉と一致する
//   トークンを送った端末を "owner" として扱います。管理者は公開版を
//   自分のスマホで開くとき、最初に1回だけ
//   https://（公開URL）/?admin=（ADMIN_TOKENの合言葉）
//   の形で開くと、その端末が管理者として記録されます。

import { sql } from "drizzle-orm";
import express from "express";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { db, pool } from "./db.js";
import { handlers } from "./handlers.js";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "public");

export function playerKeyOf(req: express.Request): string {
  const token = req.header("x-player-token") ?? "";
  const adminToken = process.env.ADMIN_TOKEN ?? "";
  if (adminToken && token && token === adminToken) return "owner";
  if (/^[A-Za-z0-9_-]{8,80}$/.test(token)) return `device:${token}`;
  return "device:anonymous";
}

const app = express();
app.use(express.json({ limit: "2mb" }));

app.get("/healthz", async (_req: express.Request, res: express.Response) => {
  try {
    await db.execute(sql`select 1`);
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.post("/actions", async (req: express.Request, res: express.Response) => {
  const body = req.body as { action?: unknown; args?: unknown };
  const name = typeof body?.action === "string" ? body.action : "";
  const handler = handlers[name];
  if (!handler) {
    res.status(404).json({ error: `unknown action: ${name}` });
    return;
  }
  try {
    const args = (body.args ?? {}) as Record<string, unknown>;
    const result = await handler(playerKeyOf(req), args);
    res.json({ data: result });
  } catch (e) {
    const raw = e instanceof Error ? e.message : "";
    // DB ドライバ等の内部エラー文はそのまま出さず、汎用の文言にします
    // （ハンドラが意図して投げる日本語の理由はそのまま返ります）。
    const message =
      raw && !raw.startsWith("Failed query") && raw.length <= 120
        ? raw
        : "サーバーでエラーが発生しました。時間をおいてもう一度お試しください";
    if (message !== raw) console.error(`action ${name} failed:`, raw.slice(0, 300));
    res.status(400).json({ error: message });
  }
});

// 静的配信＋SPA フォールバック（PWA の start_url "." が開けるように）。
app.use(express.static(PUBLIC_DIR, { maxAge: "1h", index: false }));
app.get("*", (_req: express.Request, res: express.Response) => {
  res.sendFile(join(PUBLIC_DIR, "index.html"));
});

// 起動時にテーブルを用意してから待ち受けます。失敗しても静的配信と
// エラー応答は続けられるよう、ここでは落とさずログだけ残します
// （DATABASE_URL の設定漏れなら /healthz が 503 を返します）。
async function ensureTables(): Promise<void> {
  try {
    const initSql = readFileSync(join(here, "..", "drizzle-pg", "0001_init.sql"), "utf8");
    // 複数文を1回で流すため drizzle ではなく pg の query を直接使います
    // （initDb.ts と同じ方法）。
    await pool.query(initSql);
    console.log("Neon のテーブルを確認しました（無ければ作成済み）");
  } catch (e) {
    console.error("テーブルの自動作成に失敗しました:", e instanceof Error ? e.message : e);
  }
}

const port = Number(process.env.PORT ?? 3000);
await ensureTables();
app.listen(port, () => {
  console.log(`jikuzatsu-taisen server listening on :${port}`);
});

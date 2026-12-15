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
//
// ADMIN_TOKEN がサーバーに届かない事故の対策（2026-12-15 の不具合）:
//   このサービスは Render の Blueprint 管理です。render.yaml に宣言
//   されていない環境変数をダッシュボードで追加しただけでは、Blueprint
//   の同期でサービス本体に行き渡らないことがありました（宣言済みの
//   DATABASE_URL は届くのに、未宣言の ADMIN_TOKEN だけ届かず、合言葉が
//   一致しない＝管理者になれない、という症状になりました）。そのため
//   ADMIN_TOKEN は render.yaml に `sync: false` で宣言してあります
//   （値はリポジトリに残らず、Render の画面で入れた値がそのまま
//   サービスの環境変数になります。DATABASE_URL と同じ方式です）。
//   あわせて、照合では両側の前後の空白を取り除き、起動ログに
//   「読み込めたか・何文字か」だけを残します（合言葉そのものは
//   ログに出しません）。届いていない場合は Logs で一目で分かります。

import { sql } from "drizzle-orm";
import express from "express";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { db, pool } from "./db.js";
import { handlers } from "./handlers.js";

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, "..", "public");

// 環境変数の合言葉は前後の空白を取り除いて読みます（ダッシュボードへ
// 貼り付けたときに空白や改行が紛れても、照合が外れないように）。
// 値そのものはログ・レスポンスのどこにも出しません。
function adminTokenEnv(): string {
  return (process.env.ADMIN_TOKEN ?? "").trim();
}

export function playerKeyOf(req: express.Request): string {
  const token = (req.header("x-player-token") ?? "").trim();
  const adminToken = adminTokenEnv();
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
  // 管理者の合言葉がこのプロセスに届いているかを、起動ログで
  // 確認できるようにします（文字数だけ。合言葉そのものは出しません）。
  // 「未設定です」と出る場合は、環境変数がサービス本体に行き渡って
  // いません（render.yaml の宣言と Render の Environment を確認）。
  const adminToken = adminTokenEnv();
  if (adminToken) {
    console.log(`管理者の合言葉（ADMIN_TOKEN）を読み込みました（${adminToken.length}文字）`);
  } else {
    console.log("管理者の合言葉（ADMIN_TOKEN）は未設定です（管理者付与は無効）");
  }
});

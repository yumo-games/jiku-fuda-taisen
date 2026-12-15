# 公開用サーバー（Render + Neon）— 完成版

このフォルダは、ゲームを Render（無料 Web サービス）＋ Neon（無料
Postgres）で公開するためのサーバー **完成版** です。今の環境（Muse）の
サーバーとは別物で、今の環境の動作・データには影響しません。

Render の Web サービス1つで、画面の配信とゲームの保存・対人戦 API の
両方を担います。接続先は環境変数 `DATABASE_URL`（Neon の接続文字列）
だけです。

## 中身

| ファイル | 役割 |
|---|---|
| `package.json` | Node 20 用。依存は express / pg / drizzle-orm のみ |
| `src/index.ts` | 入口。静的配信＋ `POST /actions` API、起動時のテーブル自動作成、プレイヤー判定（端末ID方式） |
| `src/handlers.ts` | **全アクションの実装。** プロフィール・戦績・デッキ（通常／キャンペーン）・所持カード・ガチャ・欠片交換・対人戦の部屋作成／参加／ランダムマッチ／状態同期（ポーリング＋version 楽観ロック）／マリガン／退出・勝利確定まで、今の環境の `server/src/actions.ts` と同じルール・同じ数値・同じエラー文言 |
| `src/gachaCatalog.ts` | ガチャ対象カードの一覧（今の環境の `server/src/gachaCatalog.ts` と同一） |
| `src/db.ts` | 環境変数 `DATABASE_URL` から Neon へ接続（プール版エンドポイント推奨） |
| `src/schema-pg.ts` | 現在の SQLite スキーマと同一列の Postgres 版 |
| `src/initDb.ts` | テーブル作成（`npm run db:init`）。通常は起動時に自動作成されるため実行不要。手元で試すとき用 |
| `drizzle-pg/0001_init.sql` | 初期テーブルの SQL（Neon の SQL Editor に貼っても同じ） |
| `public/` | 画面ファイル（ビルド済みゲーム一式＋ `manifest.webmanifest` / `sw.js` / `icons/`）。パッケージの zip には最初からこの形で入っています |

## 今の環境（Muse）版との対応

1. **DB の種類**: SQLite（ファイル1つ）→ Neon の Postgres。
   スキーマは `src/schema-pg.ts`。列名・意味は同一で、違いは日時列が
   TIMESTAMPTZ になったことと、`pvp_rooms` の lastSeen が BIGINT
   （ミリ秒の数値のまま）になったことだけです。
2. **接続方法**: ファイルパスではなく、環境変数 `DATABASE_URL` の
   接続文字列で繋ぎます（`src/db.ts`）。実値は Render の画面でだけ
   設定し、コードやリポジトリには書きません。
3. **アクションの実行基盤**: `@hatch/space-sdk` の `defineAction` /
   `ctx` は Muse 環境専用なので、公開版では express の
   `POST /actions` ディスパッチャに置き換えてあります。応答の形は
   クライアントが期待する `{ data: … }` / `{ error: … }` です。
   リクエスト検証は元の zod スキーマと同じ範囲を `handlers.ts` の
   検証関数で行います。
4. **プレイヤー判定**: `ctx.viewer`（Muse のアカウント判定）は
   使えないため、端末ごとのランダムID（クライアントが localStorage に
   持ち、`x-player-token` ヘッダで送信。対人戦の端末IDと同じもの）で
   `player_key` を作ります。管理者は環境変数 `ADMIN_TOKEN` の合言葉と
   一致した端末だけを `owner` として扱います。管理者は公開版を
   自分のスマホで開くとき、最初に1回だけ
   `https://（公開URL）/?admin=（合言葉）` の形で開くと、その端末の
   トークンが合言葉に置き換わって管理者になります。
5. **データ移行**: 今の環境のセーブデータ（app.db）は公開版へは
   持ち込みません。公開版は全員新規スタートです（カード絵・動画の
   素材はクライアント側に含まれます）。
6. **テーブル作成**: 起動時に `drizzle-pg/0001_init.sql` を自動で
   実行します（IF NOT EXISTS なので再起動しても安全）。Render の
   無料プランには Shell が無いため、手動の初期化は不要な作りに
   してあります。

## 起動までの流れ（概要）

詳しい手順はリポジトリのルートにある
「手順書-管理者向け-Render-Neon.md」が正本です。

1. Neon でプロジェクトを作り、接続文字列（プール版）を控える
2. パッケージの zip を GitHub リポジトリに上げる（自動展開される）
3. Render で Blueprint からデプロイし、環境変数 `DATABASE_URL`
   （と必要なら `ADMIN_TOKEN`）を設定する
4. 発行された URL を開いて動作確認する（テーブルは自動作成済み）

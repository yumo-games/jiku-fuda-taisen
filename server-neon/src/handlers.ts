// 時空札伝 対戦 — 公開用サーバーのアクション実装（完成版）
//
// 今の環境（Muse）の server/src/actions.ts の全アクションを、
// Render + Neon でそのまま動く形に移植したものです。ルール・数値・
// エラー文言は元の実装と同一です。違いは実行基盤だけです:
//   - ctx.db<typeof schema>()（SQLite）→ ./db.js の db（Postgres）
//   - schema（SQLite 版）→ ./schema-pg.js（列は同一）
//   - プレイヤー判定: Muse の viewer ではなく、リクエストの
//     x-player-token ヘッダ（端末ID）。ADMIN_TOKEN と一致する端末だけが
//     管理者 "owner" になります（index.ts の playerKeyOf）。
//   - リクエスト検証: zod の代わりに下の小さな検証関数で、元の
//     request スキーマと同じ範囲（文字列の長さ・件数・数値範囲）を
//     チェックします。不正な値は日本語のエラーで弾きます。
//
// レスポンスの形は元のアクションの response スキーマと同一で、
// index.ts が { data: … } に包んで返します（クライアント側の
// createActionClient が期待する形）。

import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "./db.js";
import * as schema from "./schema-pg.js";
import { GACHA_CATALOG, LEADER_ELEMENTS } from "./gachaCatalog.js";

export type Handler = (playerKey: string, args: Record<string, unknown>) => Promise<unknown>;

// ---------------- 小さな検証ヘルパー（元の zod スキーマと同等） ----------------

function str(v: unknown, min: number, max: number, label: string): string {
  if (typeof v !== "string" || v.length < min || v.length > max) {
    throw new Error(`${label}が正しくありません`);
  }
  return v;
}

function intIn(v: unknown, min: number, max: number, label: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${label}が正しくありません`);
  }
  return v;
}

function bool(v: unknown, label: string): boolean {
  if (typeof v !== "boolean") throw new Error(`${label}が正しくありません`);
  return v;
}

function strArray(v: unknown, label: string): string[] {
  if (!Array.isArray(v) || !v.every((c) => typeof c === "string")) {
    throw new Error(`${label}が正しくありません`);
  }
  return v as string[];
}

function cardIdList(v: unknown, exactLen: number | null, label: string): string[] {
  const arr = strArray(v, label);
  if (exactLen !== null && arr.length !== exactLen) throw new Error(`${label}が正しくありません`);
  for (const id of arr) {
    if (id.length < 1 || id.length > 40) throw new Error(`${label}が正しくありません`);
  }
  return arr;
}

function oneOf<T extends string>(v: unknown, values: readonly T[], label: string): T {
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw new Error(`${label}が正しくありません`);
  }
  return v as T;
}

// ---------------- 共通の定数・ヘルパー（元の actions.ts と同一） ----------------

function campaignStageCoins(stage: number): number {
  return 30 + (stage - 1) * 10;
}
function campaignRunCoins(stagesCleared: number): number {
  let total = 0;
  for (let s = 1; s <= stagesCleared; s++) total += campaignStageCoins(s);
  return total;
}

// ドラフト戦のコイン: 1勝目50、勝つごとに倍々（50, 100, 200, 400, …）。
// 勝った瞬間に付与するので、後で負けても取り戻しません。付与額の計算は
// 連勝20で頭打ち（50 × 2^19）にして、不正な連勝値で残高が膨らまない
// ようにします（元の actions.ts の draftWinCoins と同一）。
function draftWinCoins(streak: number): number {
  const s = Math.max(1, Math.min(20, Math.floor(streak)));
  return 50 * 2 ** (s - 1);
}
const CAMPAIGN_DEFEAT_COINS = 10;

const PACK_SIZE = 5;
const PACK_PRICE = 30;
const LEADER_PACK_PRICE = 50;
const RARITY_WEIGHT: Record<string, number> = { N: 100, R: 55, SR: 22, SSR: 6 };
const LEADER_ELEMENT_BOOST = 3.5;
const SHARDS_PER_DUPLICATE: Record<string, number> = { N: 1, R: 3, SR: 8, SSR: 20 };
const EXCHANGE_COST: Record<string, number> = { N: 10, R: 25, SR: 60, SSR: 150 };

const CATALOG_MAP = new Map(GACHA_CATALOG.map((c) => [c.id, c]));
const OWNER_KEY = "owner";

// HARUTO (UR) はガチャのカタログには入れません（引けず、欠片交換も
// できません）。ただし所持・デッキ編成ができるカードではあるので、
// 所持一覧やデッキ検証はこの「所持可能」判定を通します。管理者の
// 全カード付与には従来どおり2枚含まれ、専用プレゼントコードで
// 1枚だけ渡せます。
const HARUTO_CARD_ID = "haruto";
const SPECIAL_OWNABLE_IDS: ReadonlySet<string> = new Set([HARUTO_CARD_ID]);

function isOwnableCard(cardId: string): boolean {
  return CATALOG_MAP.has(cardId) || SPECIAL_OWNABLE_IDS.has(cardId);
}

type ProfileRow = typeof schema.playerProfile.$inferSelect;

function profileFields(prev: ProfileRow | undefined) {
  return {
    coins: prev?.coins ?? 0,
    shards: prev?.shards ?? 0,
    campaignBestStage: prev?.campaignBestStage ?? 0,
    campaignRuns: prev?.campaignRuns ?? 0,
    campaignWins: prev?.campaignWins ?? 0,
    collectionSeeded: prev?.collectionSeeded ?? 0,
    showcaseSeenSig: prev?.showcaseSeenSig ?? "",
    draftBestStreak: prev?.draftBestStreak ?? 0,
    draftRuns: prev?.draftRuns ?? 0,
    draftWins: prev?.draftWins ?? 0,
  };
}

async function loadProfile(key: string): Promise<ProfileRow | undefined> {
  const rows = await db.select().from(schema.playerProfile).where(eq(schema.playerProfile.playerKey, key));
  return rows[0];
}

async function saveProfile(
  key: string,
  values: {
    coins: number;
    shards: number;
    campaignBestStage: number;
    campaignRuns: number;
    campaignWins: number;
    collectionSeeded: number;
    showcaseSeenSig: string;
    draftBestStreak: number;
    draftRuns: number;
    draftWins: number;
  },
): Promise<void> {
  await db
    .insert(schema.playerProfile)
    .values({ playerKey: key, ...values })
    .onConflictDoUpdate({
      target: schema.playerProfile.playerKey,
      set: { ...values, updatedAt: new Date() },
    });
}

async function loadOwnedRows(key: string) {
  return db.select().from(schema.playerCards).where(eq(schema.playerCards.playerKey, key));
}

async function upsertCard(key: string, cardId: string, count: number): Promise<void> {
  await db
    .insert(schema.playerCards)
    .values({ playerKey: key, cardId, count })
    .onConflictDoUpdate({
      target: [schema.playerCards.playerKey, schema.playerCards.cardId],
      set: { count, updatedAt: new Date() },
    });
}

function ownedList(rows: { cardId: string; count: number }[]): { cardId: string; count: number }[] {
  return rows
    .filter((r) => isOwnableCard(r.cardId) && r.count > 0)
    .map((r) => ({ cardId: r.cardId, count: Math.min(2, r.count) }));
}

function parseDeckJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) && parsed.every((c) => typeof c === "string") ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

function readDecks(rows: { leaderId: string; cards: string }[]): { leaderId: string; cards: string[] }[] {
  const decks: { leaderId: string; cards: string[] }[] = [];
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.cards);
      if (Array.isArray(parsed) && parsed.every((c) => typeof c === "string")) {
        decks.push({ leaderId: row.leaderId, cards: parsed as string[] });
      }
    } catch {
      // Skip a corrupted row rather than failing the whole list.
    }
  }
  return decks;
}

function assertDeckShape(deck: string[]): void {
  const counts = new Map<string, number>();
  for (const id of deck) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const n of counts.values()) {
    if (n > 2) throw new Error("同じカードは2枚までです");
  }
}

// ---------------- 対人戦ヘルパー ----------------

const PVP_STALE_MS = 180_000;
const PVP_RANDOM_OPEN_MS = 10 * 60_000;
// 部屋の復帰が効く期間: 対戦中はどちらかが1日以内に見えていれば、
// 待機中は作ってから30分以内なら、同じ部屋に戻れる。
const PVP_RESUME_PLAYING_MS = 24 * 60 * 60_000;
const PVP_RESUME_WAITING_MS = 30 * 60_000;
const PVP_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function makeRoomCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += PVP_CODE_CHARS[Math.floor(Math.random() * PVP_CODE_CHARS.length)];
  }
  return code;
}

type PvpRoomRow = typeof schema.pvpRooms.$inferSelect;

async function loadRoom(roomId: string): Promise<PvpRoomRow> {
  const rows = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.id, roomId));
  const room = rows[0];
  if (!room) throw new Error("部屋が見つかりませんでした");
  return room;
}

function pvpRoleOf(room: PvpRoomRow, clientToken: string): "host" | "guest" | null {
  if (room.hostToken === clientToken) return "host";
  if (room.guestToken && room.guestToken === clientToken) return "guest";
  return null;
}

// ---------------- アクション本体 ----------------

export const handlers: Record<string, Handler> = {
  getViewerInfo: async (playerKey) => ({ isAdmin: playerKey === OWNER_KEY }),

  getStats: async (playerKey) => {
    const rows = await db.select().from(schema.battleRecords).where(eq(schema.battleRecords.playerKey, playerKey));
    const byLeader = new Map<string, { wins: number; losses: number }>();
    let totalWins = 0;
    let totalLosses = 0;
    for (const row of rows) {
      const leaderId = row.leaderId === "madoshi" ? "hatsumeika" : row.leaderId;
      const entry = byLeader.get(leaderId) ?? { wins: 0, losses: 0 };
      if (row.result === "win") {
        entry.wins += 1;
        totalWins += 1;
      } else {
        entry.losses += 1;
        totalLosses += 1;
      }
      byLeader.set(leaderId, entry);
    }
    return {
      totalWins,
      totalLosses,
      byLeader: [...byLeader.entries()].map(([leaderId, v]) => ({ leaderId, wins: v.wins, losses: v.losses })),
    };
  },

  recordResult: async (playerKey, args) => {
    const leaderId = str(args.leaderId, 1, 40, "リーダー");
    const enemyLeaderId = str(args.enemyLeaderId, 1, 40, "相手リーダー");
    const result = oneOf(args.result, ["win", "lose"] as const, "勝敗");
    const turns = intIn(args.turns, 1, 200, "ターン数");
    await db.insert(schema.battleRecords).values({ playerKey, leaderId, enemyLeaderId, result, turns });
    return { ok: true as const };
  },

  getDecks: async (playerKey) => {
    // One-time-per-read migration from the retired campaign-only deck
    // store: a campaign deck becomes the leader's shared deck only
    // when that leader has no shared deck yet (an existing shared
    // deck always wins, and rows are never rewritten or deleted).
    const legacyRows = await db
      .select()
      .from(schema.playerCampaignDecks)
      .where(eq(schema.playerCampaignDecks.playerKey, playerKey));
    if (legacyRows.length > 0) {
      const existing = await db
        .select({ leaderId: schema.playerDecks.leaderId })
        .from(schema.playerDecks)
        .where(eq(schema.playerDecks.playerKey, playerKey));
      const have = new Set(existing.map((r) => r.leaderId));
      for (const row of legacyRows) {
        if (have.has(row.leaderId)) continue;
        await db
          .insert(schema.playerDecks)
          .values({ playerKey, leaderId: row.leaderId, cards: row.cards })
          .onConflictDoNothing();
        have.add(row.leaderId);
      }
    }
    const rows = await db.select().from(schema.playerDecks).where(eq(schema.playerDecks.playerKey, playerKey));
    return { decks: readDecks(rows) };
  },

  saveDeck: async (playerKey, args) => {
    const leaderId = str(args.leaderId, 1, 40, "リーダー");
    const cards = cardIdList(args.cards, 24, "デッキ");
    assertDeckShape(cards);
    // Decks are unified (versus, campaign and online versus share this
    // one store) and built from owned cards only. Decks saved before
    // this rule are never rewritten — they stay usable as stored.
    const profile = await loadProfile(playerKey);
    if ((profile?.collectionSeeded ?? 0) !== 1) {
      throw new Error("コレクションの準備がまだ終わっていません。いったんトップ画面に戻ってからお試しください");
    }
    const counts = new Map<string, number>();
    for (const id of cards) counts.set(id, (counts.get(id) ?? 0) + 1);
    const cardRows = await loadOwnedRows(playerKey);
    const owned = new Map(cardRows.map((r) => [r.cardId, Math.min(2, Math.max(0, r.count))]));
    for (const [id, n] of counts) {
      if (!isOwnableCard(id)) throw new Error("デッキに入れられないカードが含まれています");
      if ((owned.get(id) ?? 0) < n) {
        throw new Error("所持していないカードが含まれています");
      }
    }
    await db
      .insert(schema.playerDecks)
      .values({ playerKey, leaderId, cards: JSON.stringify(cards) })
      .onConflictDoUpdate({
        target: [schema.playerDecks.playerKey, schema.playerDecks.leaderId],
        set: { cards: JSON.stringify(cards), updatedAt: new Date() },
      });
    return { ok: true as const };
  },

  getProfile: async (playerKey) => {
    const row = await loadProfile(playerKey);
    return {
      coins: row?.coins ?? 0,
      shards: row?.shards ?? 0,
      campaignBestStage: row?.campaignBestStage ?? 0,
      campaignRuns: row?.campaignRuns ?? 0,
      campaignWins: row?.campaignWins ?? 0,
      showcaseSeenSig: row?.showcaseSeenSig ?? "",
      draftBestStreak: row?.draftBestStreak ?? 0,
      draftRuns: row?.draftRuns ?? 0,
      draftWins: row?.draftWins ?? 0,
    };
  },

  markShowcaseSeen: async (playerKey, args) => {
    const sig = str(args.sig, 1, 2000, "紹介の署名");
    const prev = await loadProfile(playerKey);
    if ((prev?.showcaseSeenSig ?? "") !== sig) {
      await saveProfile(playerKey, { ...profileFields(prev), showcaseSeenSig: sig });
    }
    return { ok: true as const };
  },

  issueGiftCode: async (playerKey, args) => {
    if (playerKey !== OWNER_KEY) {
      throw new Error("プレゼントコードの発行は管理者だけが使えます");
    }
    const coins = intIn(args.coins, 1, 100000, "コインの額");
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += PVP_CODE_CHARS[Math.floor(Math.random() * PVP_CODE_CHARS.length)];
      }
      const existing = await db.select().from(schema.giftCodes).where(eq(schema.giftCodes.code, code));
      if (existing.length > 0) continue;
      await db.insert(schema.giftCodes).values({ code, coins, kind: "coins" });
      return { ok: true as const, code, coins };
    }
    throw new Error("コードを発行できませんでした。もう一度お試しください");
  },

  issueHarutoGiftCode: async (playerKey) => {
    if (playerKey !== OWNER_KEY) {
      throw new Error("プレゼントコードの発行は管理者だけが使えます");
    }
    // HARUTO の専用コードは、世界で1回だけ発行できます。
    const prior = await db.select().from(schema.giftCodes).where(eq(schema.giftCodes.cardId, HARUTO_CARD_ID));
    if (prior.length > 0) {
      throw new Error("HARUTOのプレゼントコードはすでに発行されています（発行は1回だけです）");
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += PVP_CODE_CHARS[Math.floor(Math.random() * PVP_CODE_CHARS.length)];
      }
      const existing = await db.select().from(schema.giftCodes).where(eq(schema.giftCodes.code, code));
      if (existing.length > 0) continue;
      await db.insert(schema.giftCodes).values({ code, coins: 0, kind: "card", cardId: HARUTO_CARD_ID });
      return { ok: true as const, code, cardId: HARUTO_CARD_ID };
    }
    throw new Error("コードを発行できませんでした。もう一度お試しください");
  },

  listGiftCodes: async (playerKey) => {
    if (playerKey !== OWNER_KEY) {
      throw new Error("プレゼントコードの一覧は管理者だけが見られます");
    }
    const rows = await db.select().from(schema.giftCodes).orderBy(desc(schema.giftCodes.createdAt));
    return {
      codes: rows.map((r) => ({
        code: r.code,
        coins: r.coins,
        kind: r.kind,
        cardId: r.cardId ?? null,
        used: r.usedBy != null,
        createdAt: r.createdAt.getTime(),
      })),
    };
  },

  redeemGiftCode: async (playerKey, args) => {
    const code = str(args.code, 1, 12, "コード").trim().toUpperCase();
    const rows = await db.select().from(schema.giftCodes).where(eq(schema.giftCodes.code, code));
    const row = rows[0];
    if (!row) throw new Error("そのコードは見つかりませんでした。入力を確認してください");
    if (row.usedBy != null) throw new Error("このコードはもう使われています");
    if (row.kind === "card") {
      // HARUTO 専用コード: すでに持っている人は受け取れません
      // （コードは未使用のまま残ります）。
      const cardId = row.cardId ?? HARUTO_CARD_ID;
      const cardRows = await loadOwnedRows(playerKey);
      const current = cardRows.find((r) => r.cardId === cardId);
      if ((current?.count ?? 0) >= 1) throw new Error("HARUTOはすでに持っています");
      const claimedCard = await db
        .update(schema.giftCodes)
        .set({ usedBy: playerKey, usedAt: new Date() })
        .where(and(eq(schema.giftCodes.code, code), isNull(schema.giftCodes.usedBy)))
        .returning({ code: schema.giftCodes.code });
      if (claimedCard.length === 0) throw new Error("このコードはもう使われています");
      await upsertCard(playerKey, cardId, 1);
      const prevCard = await loadProfile(playerKey);
      return {
        ok: true as const,
        coinsGranted: 0,
        coins: prevCard?.coins ?? 0,
        kind: "card" as const,
        cardId,
        cardGranted: true,
      };
    }
    // 未使用の間だけ確定させる条件付き更新で、二人が同時に入力しても
    // 受け取れるのは先に確定した一人だけにします（元の実装と同じ）。
    const claimed = await db
      .update(schema.giftCodes)
      .set({ usedBy: playerKey, usedAt: new Date() })
      .where(and(eq(schema.giftCodes.code, code), isNull(schema.giftCodes.usedBy)))
      .returning({ code: schema.giftCodes.code });
    if (claimed.length === 0) throw new Error("このコードはもう使われています");
    const prev = await loadProfile(playerKey);
    const base = profileFields(prev);
    const coins = base.coins + row.coins;
    await saveProfile(playerKey, { ...base, coins });
    return { ok: true as const, coinsGranted: row.coins, coins, kind: "coins" as const, cardId: null, cardGranted: false };
  },

  recordCampaignResult: async (playerKey, args) => {
    const stagesCleared = intIn(args.stagesCleared, 0, 100, "クリアしたステージ数");
    const defeated = args.defeated === undefined ? false : bool(args.defeated, "敗北フラグ");
    const prev = await loadProfile(playerKey);
    const coinsEarned = campaignRunCoins(stagesCleared) + (defeated ? CAMPAIGN_DEFEAT_COINS : 0);
    const next = {
      coins: (prev?.coins ?? 0) + coinsEarned,
      campaignBestStage: Math.max(prev?.campaignBestStage ?? 0, stagesCleared),
      campaignRuns: (prev?.campaignRuns ?? 0) + 1,
      campaignWins: (prev?.campaignWins ?? 0) + stagesCleared,
    };
    await saveProfile(playerKey, { ...profileFields(prev), ...next });
    return { ok: true as const, coinsEarned, ...next };
  },

  // ドラフト戦で1勝した瞬間の記録: その勝ちのコインを即時付与し
  // （1勝目50、以降倍々）、最高連勝と通算勝利を更新します。
  // 付与したコインは、その後に負けても取り戻しません。
  recordDraftWin: async (playerKey, args) => {
    const streak = intIn(args.streak, 1, 100, "連勝数");
    const prev = await loadProfile(playerKey);
    const base = profileFields(prev);
    const coinsEarned = draftWinCoins(streak);
    const next = {
      ...base,
      coins: base.coins + coinsEarned,
      draftBestStreak: Math.max(base.draftBestStreak, streak),
      draftWins: base.draftWins + 1,
    };
    await saveProfile(playerKey, next);
    return {
      ok: true as const,
      coinsEarned,
      coins: next.coins,
      draftBestStreak: next.draftBestStreak,
      draftWins: next.draftWins,
    };
  },

  // ドラフト戦の1周が終わったとき（敗北または任意終了）の記録:
  // 終了した周回を1回数え、最高連勝を保ちます。コインは動きません
  // （各勝ちの分は recordDraftWin がすでに付与済み）。対戦に一度も
  // 入らず破棄された周回はクライアント側が呼ばないので数えません。
  recordDraftRunEnd: async (playerKey, args) => {
    const streak = intIn(args.streak, 0, 100, "連勝数");
    const prev = await loadProfile(playerKey);
    const base = profileFields(prev);
    const next = {
      ...base,
      draftBestStreak: Math.max(base.draftBestStreak, streak),
      draftRuns: base.draftRuns + 1,
    };
    await saveProfile(playerKey, next);
    return {
      ok: true as const,
      draftBestStreak: next.draftBestStreak,
      draftRuns: next.draftRuns,
      draftWins: next.draftWins,
    };
  },

  getCollection: async (playerKey) => {
    const profile = await loadProfile(playerKey);
    const rows = await loadOwnedRows(playerKey);
    return {
      seeded: (profile?.collectionSeeded ?? 0) === 1,
      shards: profile?.shards ?? 0,
      owned: ownedList(rows),
    };
  },

  seedCollection: async (playerKey, args) => {
    if (!Array.isArray(args.entries) || args.entries.length < 1 || args.entries.length > 300) {
      throw new Error("初期コレクションの内容が正しくありません");
    }
    const entries = args.entries.map((e) => {
      const o = (e ?? {}) as Record<string, unknown>;
      return {
        cardId: str(o.cardId, 1, 40, "カード"),
        count: intIn(o.count, 1, 2, "枚数"),
      };
    });
    const prev = await loadProfile(playerKey);
    if ((prev?.collectionSeeded ?? 0) === 1) {
      const rows = await loadOwnedRows(playerKey);
      return { seeded: true, shards: prev?.shards ?? 0, owned: ownedList(rows) };
    }
    const merged = new Map<string, number>();
    for (const e of entries) {
      if (!isOwnableCard(e.cardId)) continue;
      merged.set(e.cardId, Math.max(merged.get(e.cardId) ?? 0, Math.min(2, e.count)));
    }
    if (merged.size === 0) throw new Error("初期コレクションに有効なカードがありません");
    for (const [cardId, count] of merged) {
      await upsertCard(playerKey, cardId, count);
    }
    const base = profileFields(prev);
    await saveProfile(playerKey, { ...base, collectionSeeded: 1 });
    return {
      seeded: true,
      shards: base.shards,
      owned: [...merged.entries()].map(([cardId, count]) => ({ cardId, count })),
    };
  },

  grantFullCollection: async (playerKey) => {
    if (playerKey !== OWNER_KEY) {
      throw new Error("全カードの付与は管理者だけが使えます");
    }
    for (const c of GACHA_CATALOG) {
      await upsertCard(playerKey, c.id, 2);
    }
    // HARUTO も管理者の調整用所持に2枚含めます（管理者は別枠）。
    await upsertCard(playerKey, HARUTO_CARD_ID, 2);
    const prev = await loadProfile(playerKey);
    const base = profileFields(prev);
    await saveProfile(playerKey, { ...base, collectionSeeded: 1 });
    const rows = await loadOwnedRows(playerKey);
    return { seeded: true, shards: base.shards, owned: ownedList(rows) };
  },

  drawPack: async (playerKey, args) => {
    const packType = oneOf(args.packType, ["standard", "leader"] as const, "パックの種類");
    const leaderIdArg = args.leaderId === undefined ? undefined : str(args.leaderId, 1, 40, "リーダー");
    const leaderElement = packType === "leader" ? (leaderIdArg ? LEADER_ELEMENTS[leaderIdArg] : undefined) : undefined;
    if (packType === "leader" && !leaderElement) {
      throw new Error("リーダーパックにはリーダーの指定が必要です");
    }
    const price = packType === "leader" ? LEADER_PACK_PRICE : PACK_PRICE;
    const prev = await loadProfile(playerKey);
    const coins = prev?.coins ?? 0;
    if (coins < price) throw new Error("コインが足りません");
    const cardRows = await loadOwnedRows(playerKey);
    const working = new Map<string, number>();
    for (const r of cardRows) {
      if (CATALOG_MAP.has(r.cardId)) working.set(r.cardId, Math.min(2, Math.max(0, r.count)));
    }
    const weightOf = (cardId: string): number => {
      const info = CATALOG_MAP.get(cardId);
      if (!info) return 0;
      let w = RARITY_WEIGHT[info.rarity] ?? 10;
      const owned = working.get(cardId) ?? 0;
      w *= owned <= 0 ? 3 : owned === 1 ? 1.8 : 0.2;
      if (leaderElement && info.element === leaderElement) w *= LEADER_ELEMENT_BOOST;
      return w;
    };
    const drawn: { cardId: string; outcome: "new" | "copy" | "shard"; shardsGained: number; countAfter: number }[] = [];
    let shardsGainedTotal = 0;
    for (let n = 0; n < PACK_SIZE; n++) {
      let totalW = 0;
      for (const c of GACHA_CATALOG) totalW += weightOf(c.id);
      let r = Math.random() * totalW;
      let picked = GACHA_CATALOG[GACHA_CATALOG.length - 1]!;
      for (const c of GACHA_CATALOG) {
        r -= weightOf(c.id);
        if (r <= 0) {
          picked = c;
          break;
        }
      }
      const ownedNow = working.get(picked.id) ?? 0;
      if (ownedNow < 2) {
        working.set(picked.id, ownedNow + 1);
        drawn.push({
          cardId: picked.id,
          outcome: ownedNow === 0 ? "new" : "copy",
          shardsGained: 0,
          countAfter: ownedNow + 1,
        });
      } else {
        const gain = SHARDS_PER_DUPLICATE[picked.rarity] ?? 1;
        shardsGainedTotal += gain;
        drawn.push({ cardId: picked.id, outcome: "shard", shardsGained: gain, countAfter: 2 });
      }
    }
    const changed = new Set(drawn.filter((d) => d.outcome !== "shard").map((d) => d.cardId));
    for (const cardId of changed) {
      await upsertCard(playerKey, cardId, working.get(cardId) ?? 0);
    }
    const nextCoins = coins - price;
    const nextShards = (prev?.shards ?? 0) + shardsGainedTotal;
    await saveProfile(playerKey, { ...profileFields(prev), coins: nextCoins, shards: nextShards });
    return { ok: true as const, cards: drawn, coins: nextCoins, shards: nextShards };
  },

  exchangeCard: async (playerKey, args) => {
    const cardId = str(args.cardId, 1, 40, "カード");
    const info = CATALOG_MAP.get(cardId);
    if (!info) throw new Error("そのカードは交換できません");
    const cost = EXCHANGE_COST[info.rarity] ?? 0;
    const prev = await loadProfile(playerKey);
    const shards = prev?.shards ?? 0;
    if (shards < cost) throw new Error("欠片が足りません");
    const cardRows = await loadOwnedRows(playerKey);
    const current = cardRows.find((r) => r.cardId === cardId);
    const ownedNow = Math.min(2, Math.max(0, current?.count ?? 0));
    if (ownedNow >= 2) throw new Error("そのカードはすでに2枚持っています");
    const nextCount = ownedNow + 1;
    await upsertCard(playerKey, cardId, nextCount);
    const nextShards = shards - cost;
    await saveProfile(playerKey, { ...profileFields(prev), shards: nextShards });
    return { ok: true as const, shards: nextShards, count: nextCount };
  },

  // ---------------- 対人戦（PvP） ----------------

  pvpCreateRoom: async (_playerKey, args) => {
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const mode = oneOf(args.mode, ["code", "random"] as const, "部屋の種類");
    const leaderId = str(args.leaderId, 1, 40, "リーダー");
    const deck = cardIdList(args.deck, 24, "デッキ");
    assertDeckShape(deck);
    const now = Date.now();
    const mine = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.hostToken, clientToken));
    for (const r of mine) {
      if (r.status === "waiting") {
        await db.update(schema.pvpRooms).set({ status: "closed", updatedAt: new Date() }).where(eq(schema.pvpRooms.id, r.id));
      }
    }
    let code = makeRoomCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const clash = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.code, code));
      if (!clash.some((r) => r.status === "waiting" || r.status === "playing")) break;
      code = makeRoomCode();
    }
    const id = randomUUID();
    await db.insert(schema.pvpRooms).values({
      id,
      code,
      mode,
      status: "waiting",
      hostToken: clientToken,
      hostLeaderId: leaderId,
      hostDeck: JSON.stringify(deck),
      hostLastSeen: now,
    });
    return { roomId: id, code };
  },

  pvpJoinRoom: async (_playerKey, args) => {
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const codeArg = str(args.code, 4, 10, "合言葉");
    const leaderId = str(args.leaderId, 1, 40, "リーダー");
    const deck = cardIdList(args.deck, 24, "デッキ");
    assertDeckShape(deck);
    const code = codeArg.trim().toUpperCase();
    const rows = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.code, code));
    const room = rows
      .filter((r) => r.status === "waiting" && !r.guestToken)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!room) {
      if (rows.some((r) => r.status === "playing")) throw new Error("その部屋はもう対戦が始まっています");
      throw new Error("その合言葉の部屋が見つかりませんでした。合言葉を確認してください");
    }
    if (room.hostToken === clientToken) throw new Error("自分の部屋には参加できません");
    await db
      .update(schema.pvpRooms)
      .set({
        guestToken: clientToken,
        guestLeaderId: leaderId,
        guestDeck: JSON.stringify(deck),
        guestLastSeen: Date.now(),
        updatedAt: new Date(),
      })
      .where(eq(schema.pvpRooms.id, room.id));
    return { roomId: room.id };
  },

  pvpJoinRandom: async (_playerKey, args) => {
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const leaderId = str(args.leaderId, 1, 40, "リーダー");
    const deck = cardIdList(args.deck, 24, "デッキ");
    assertDeckShape(deck);
    const now = Date.now();
    const rows = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.mode, "random"));
    const open = rows
      .filter(
        (r) =>
          r.status === "waiting" &&
          !r.guestToken &&
          r.hostToken !== clientToken &&
          now - r.createdAt.getTime() < PVP_RANDOM_OPEN_MS &&
          now - r.hostLastSeen < 60_000,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (open) {
      await db
        .update(schema.pvpRooms)
        .set({
          guestToken: clientToken,
          guestLeaderId: leaderId,
          guestDeck: JSON.stringify(deck),
          guestLastSeen: now,
          updatedAt: new Date(),
        })
        .where(eq(schema.pvpRooms.id, open.id));
      return { roomId: open.id, role: "guest" as const, waiting: false };
    }
    for (const r of rows) {
      if (r.hostToken === clientToken && r.status === "waiting") {
        await db.update(schema.pvpRooms).set({ status: "closed", updatedAt: new Date() }).where(eq(schema.pvpRooms.id, r.id));
      }
    }
    const id = randomUUID();
    await db.insert(schema.pvpRooms).values({
      id,
      code: makeRoomCode(),
      mode: "random",
      status: "waiting",
      hostToken: clientToken,
      hostLeaderId: leaderId,
      hostDeck: JSON.stringify(deck),
      hostLastSeen: now,
    });
    return { roomId: id, role: "host" as const, waiting: true };
  },

  pvpGetRoom: async (_playerKey, args) => {
    const roomId = str(args.roomId, 1, 60, "部屋ID");
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const room = await loadRoom(roomId);
    const role = pvpRoleOf(room, clientToken);
    if (!role) throw new Error("この部屋の参加者ではありません");
    const now = Date.now();
    if (role === "host" && room.hostLastSeen < now - 1000) {
      await db.update(schema.pvpRooms).set({ hostLastSeen: now }).where(eq(schema.pvpRooms.id, room.id));
      room.hostLastSeen = now;
    }
    if (role === "guest" && (room.guestLastSeen ?? 0) < now - 1000) {
      await db.update(schema.pvpRooms).set({ guestLastSeen: now }).where(eq(schema.pvpRooms.id, room.id));
      room.guestLastSeen = now;
    }
    return {
      status: room.status,
      mode: room.mode,
      code: room.code,
      isHost: role === "host",
      hasGuest: !!room.guestToken,
      hostLeaderId: room.hostLeaderId,
      guestLeaderId: room.guestLeaderId ?? null,
      hostDeck: parseDeckJson(room.hostDeck),
      guestDeck: parseDeckJson(room.guestDeck),
      stateJson: room.stateJson ?? null,
      version: room.version,
      myMulliganDone: (role === "host" ? room.hostMulligan : room.guestMulligan) === 1,
      opponentMulliganDone: (role === "host" ? room.guestMulligan : room.hostMulligan) === 1,
      opponentLastSeen: role === "host" ? (room.guestLastSeen ?? null) : room.hostLastSeen,
      nowMs: now,
    };
  },

  pvpFindMyRoom: async (_playerKey, args) => {
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const now = Date.now();
    const empty = {
      found: false,
      roomId: null,
      status: null,
      mode: null,
      code: null,
      isHost: false,
      hasGuest: false,
      hostLeaderId: null,
      guestLeaderId: null,
      stateJson: null,
      version: 0,
      myMulliganDone: false,
      opponentMulliganDone: false,
      opponentLastSeen: null,
      nowMs: now,
    };
    const asHost = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.hostToken, clientToken));
    const asGuest = await db.select().from(schema.pvpRooms).where(eq(schema.pvpRooms.guestToken, clientToken));
    const candidates = [...asHost, ...asGuest]
      .filter((r) => {
        if (r.status === "playing") {
          if (!r.stateJson) return false;
          return now - Math.max(r.hostLastSeen, r.guestLastSeen ?? 0) < PVP_RESUME_PLAYING_MS;
        }
        if (r.status === "waiting") {
          return now - r.createdAt.getTime() < PVP_RESUME_WAITING_MS;
        }
        return false;
      })
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const room = candidates[0];
    if (!room) return empty;
    const role = pvpRoleOf(room, clientToken);
    if (!role) return empty;
    if (role === "host" && room.hostLastSeen < now - 1000) {
      await db.update(schema.pvpRooms).set({ hostLastSeen: now }).where(eq(schema.pvpRooms.id, room.id));
      room.hostLastSeen = now;
    }
    if (role === "guest" && (room.guestLastSeen ?? 0) < now - 1000) {
      await db.update(schema.pvpRooms).set({ guestLastSeen: now }).where(eq(schema.pvpRooms.id, room.id));
      room.guestLastSeen = now;
    }
    return {
      found: true,
      roomId: room.id,
      status: room.status,
      mode: room.mode,
      code: room.code,
      isHost: role === "host",
      hasGuest: !!room.guestToken,
      hostLeaderId: room.hostLeaderId,
      guestLeaderId: room.guestLeaderId ?? null,
      stateJson: room.stateJson ?? null,
      version: room.version,
      myMulliganDone: (role === "host" ? room.hostMulligan : room.guestMulligan) === 1,
      opponentMulliganDone: (role === "host" ? room.guestMulligan : room.hostMulligan) === 1,
      opponentLastSeen: role === "host" ? (room.guestLastSeen ?? null) : room.hostLastSeen,
      nowMs: now,
    };
  },

  pvpSubmitState: async (_playerKey, args) => {
    const roomId = str(args.roomId, 1, 60, "部屋ID");
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const baseVersion = intIn(args.baseVersion, 0, 100000, "バージョン");
    const stateJson = str(args.stateJson, 2, 300000, "対戦データ");
    const room = await loadRoom(roomId);
    const role = pvpRoleOf(room, clientToken);
    if (!role) throw new Error("この部屋の参加者ではありません");
    if (room.status === "finished" || room.status === "closed") throw new Error("この対戦はすでに終了しています");
    let next: { active?: unknown; winner?: unknown };
    try {
      next = JSON.parse(stateJson) as { active?: unknown; winner?: unknown };
    } catch {
      throw new Error("対戦データの形式が正しくありません");
    }
    const now = Date.now();
    if (!room.stateJson) {
      if (role !== "host") throw new Error("対戦の開始はホストが行います");
      if (!room.guestToken) throw new Error("相手がまだ参加していません");
      await db
        .update(schema.pvpRooms)
        .set({ stateJson, version: 1, status: "playing", hostLastSeen: now, updatedAt: new Date() })
        .where(eq(schema.pvpRooms.id, room.id));
      return { version: 1 };
    }
    if (baseVersion !== room.version) {
      throw new Error("相手の操作と競合しました。最新の状態を取り直します");
    }
    const stored = JSON.parse(room.stateJson) as { active?: unknown; winner?: unknown };
    const finishing = next.winner === "player" || next.winner === "cpu";
    if (!finishing && !stored.winner) {
      const bothMulliganDone = room.hostMulligan === 1 && room.guestMulligan === 1;
      if (bothMulliganDone) {
        const activeRole = stored.active === "player" ? "host" : stored.active === "cpu" ? "guest" : null;
        if (activeRole && activeRole !== role) throw new Error("相手のターンです");
      }
    }
    const version = room.version + 1;
    await db
      .update(schema.pvpRooms)
      .set({
        stateJson,
        version,
        status: finishing ? "finished" : room.status,
        ...(role === "host" ? { hostLastSeen: now } : { guestLastSeen: now }),
        updatedAt: new Date(),
      })
      .where(eq(schema.pvpRooms.id, room.id));
    return { version };
  },

  pvpSubmitMulligan: async (_playerKey, args) => {
    const roomId = str(args.roomId, 1, 60, "部屋ID");
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const hand = strArray(args.hand, "手札");
    const deck = strArray(args.deck, "デッキ");
    if (hand.length > 10 || deck.length > 40) throw new Error("マリガンの内容が正しくありません");
    for (const id of [...hand, ...deck]) {
      if (id.length < 1 || id.length > 40) throw new Error("マリガンの内容が正しくありません");
    }
    const room = await loadRoom(roomId);
    const role = pvpRoleOf(room, clientToken);
    if (!role) throw new Error("この部屋の参加者ではありません");
    if (!room.stateJson) throw new Error("対戦がまだ始まっていません");
    if ((role === "host" ? room.hostMulligan : room.guestMulligan) === 1) {
      return { version: room.version };
    }
    const state = JSON.parse(room.stateJson) as {
      player: { hand: string[]; deck: string[] };
      cpu: { hand: string[]; deck: string[] };
    };
    const side = role === "host" ? state.player : state.cpu;
    const before = [...side.hand, ...side.deck].sort().join(",");
    const after = [...hand, ...deck].sort().join(",");
    if (before !== after) throw new Error("マリガンの内容が正しくありません");
    side.hand = hand;
    side.deck = deck;
    const version = room.version + 1;
    await db
      .update(schema.pvpRooms)
      .set({
        stateJson: JSON.stringify(state),
        version,
        ...(role === "host" ? { hostMulligan: 1 } : { guestMulligan: 1 }),
        updatedAt: new Date(),
      })
      .where(eq(schema.pvpRooms.id, room.id));
    return { version };
  },

  pvpLeaveRoom: async (_playerKey, args) => {
    const roomId = str(args.roomId, 1, 60, "部屋ID");
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const room = await loadRoom(roomId);
    const role = pvpRoleOf(room, clientToken);
    if (!role) throw new Error("この部屋の参加者ではありません");
    if (room.status === "waiting") {
      await db.update(schema.pvpRooms).set({ status: "closed", updatedAt: new Date() }).where(eq(schema.pvpRooms.id, room.id));
    } else if (room.status === "playing" && room.stateJson) {
      const state = JSON.parse(room.stateJson) as { winner?: unknown };
      if (!state.winner) {
        state.winner = role === "host" ? "cpu" : "player";
        await db
          .update(schema.pvpRooms)
          .set({ stateJson: JSON.stringify(state), version: room.version + 1, status: "finished", updatedAt: new Date() })
          .where(eq(schema.pvpRooms.id, room.id));
      } else {
        await db.update(schema.pvpRooms).set({ status: "finished", updatedAt: new Date() }).where(eq(schema.pvpRooms.id, room.id));
      }
    }
    return { ok: true as const };
  },

  pvpClaimWin: async (_playerKey, args) => {
    const roomId = str(args.roomId, 1, 60, "部屋ID");
    const clientToken = str(args.clientToken, 8, 80, "端末ID");
    const room = await loadRoom(roomId);
    const role = pvpRoleOf(room, clientToken);
    if (!role) throw new Error("この部屋の参加者ではありません");
    if (room.status !== "playing" || !room.stateJson) throw new Error("対戦中ではありません");
    const state = JSON.parse(room.stateJson) as { winner?: unknown };
    if (state.winner) throw new Error("この対戦はすでに終了しています");
    const opponentLastSeen = role === "host" ? room.guestLastSeen : room.hostLastSeen;
    if (opponentLastSeen == null || Date.now() - opponentLastSeen < PVP_STALE_MS) {
      throw new Error("相手の応答がまだ途切れて間もないため、勝利を確定できません");
    }
    state.winner = role === "host" ? "player" : "cpu";
    await db
      .update(schema.pvpRooms)
      .set({ stateJson: JSON.stringify(state), version: room.version + 1, status: "finished", updatedAt: new Date() })
      .where(eq(schema.pvpRooms.id, room.id));
    return { ok: true as const };
  },
};

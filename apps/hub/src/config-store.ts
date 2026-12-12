import type { RunnerCli } from "@open-counselor/core";
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from "./crypto.js";

/**
 * Owner settings from the control panel: counselors, API keys, runner tokens.
 * Every change also goes to the append-only `config_events` table (never with
 * secret values), so the settings history stays auditable.
 */

export const API_PROVIDERS = ["gemini", "openrouter", "openai", "workers-ai", "custom"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];
export type Provider = RunnerCli | ApiProvider;

export interface CounselorConfig {
  id: string;
  source: "runner" | "api";
  provider: Provider;
  keyId: string | null;
  model: string | null;
  modelName: string;
  effort: string | null;
  /** Efforts the model supports, as last seen. */
  efforts: string[];
  /** The model id was typed in by hand, so it isn't checked against the provider's list. */
  typed: boolean;
  position: number;
  inDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyInfo {
  id: string;
  provider: ApiProvider;
  label: string;
  /** Last 4 characters, or "" when the connection has no key. */
  hint: string;
  /** For custom providers: the API's base URL, e.g. https://api.example.com/v1 */
  baseUrl: string | null;
  createdAt: string;
}

export interface ApiCredential {
  key: string;
  baseUrl: string | null;
}

/**
 * Normalizes a custom provider's base URL: https only, no credentials, query
 * or fragment, no trailing slash. Returns null if it isn't acceptable.
 */
export function normalizeBaseUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
  if (!/^[a-z0-9.-]+$/i.test(u.hostname) || !u.hostname.includes(".")) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

export interface RunnerTokenInfo {
  id: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
}

const now = () => new Date().toISOString();

export async function recordConfigEvent(db: D1Database, event: string, subject: string, detail?: Record<string, unknown>): Promise<void> {
  await db
    .prepare("INSERT INTO config_events (id, created_at, event, subject, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), now(), event, subject, detail ? JSON.stringify(detail) : null)
    .run();
}

export async function listConfigEvents(db: D1Database, limit = 30) {
  const { results } = await db
    .prepare("SELECT created_at, event, subject, detail FROM config_events ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .bind(limit)
    .all<{ created_at: string; event: string; subject: string; detail: string | null }>();
  return results;
}

// ---------- counselors ----------

type ConfigRow = {
  id: string;
  source: "runner" | "api";
  provider: Provider;
  key_id: string | null;
  model: string | null;
  model_name: string;
  effort: string | null;
  efforts: string;
  typed: number | null;
  position: number;
  in_default: number;
  created_at: string;
  updated_at: string;
};

const toConfig = (r: ConfigRow): CounselorConfig => ({
  id: r.id,
  source: r.source,
  provider: r.provider,
  keyId: r.key_id,
  model: r.model,
  modelName: r.model_name,
  effort: r.effort,
  efforts: parseList(r.efforts),
  typed: r.typed === 1,
  position: r.position,
  inDefault: r.in_default === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function parseList(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export async function listCounselorConfigs(db: D1Database): Promise<CounselorConfig[]> {
  const { results } = await db.prepare("SELECT * FROM counselor_configs ORDER BY position, created_at").all<ConfigRow>();
  return results.map(toConfig);
}

export async function getCounselorConfig(db: D1Database, id: string): Promise<CounselorConfig | null> {
  const r = await db.prepare("SELECT * FROM counselor_configs WHERE id = ?").bind(id).first<ConfigRow>();
  return r ? toConfig(r) : null;
}

/** "openai/gpt-oss-120b:free" + "high" -> "gpt-oss-120b-free-high"; no model -> "codex-default". */
export function counselorIdBase(provider: string, model: string | null, effort: string | null): string {
  const name = model ? (model.replace(/^models\//, "").split("/").pop() ?? model) : `${provider}-default`;
  const base = `${name}${effort ? `-${effort}` : ""}`
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 36);
  return base || provider;
}

async function uniqueId(db: D1Database, base: string, except?: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (id === except) return id;
    const taken = await db.prepare("SELECT 1 FROM counselor_configs WHERE id = ?").bind(id).first();
    if (!taken) return id;
  }
  return `${base}-${crypto.randomUUID().slice(0, 6)}`;
}

export interface NewCounselor {
  source: "runner" | "api";
  provider: Provider;
  keyId?: string | null;
  model: string | null;
  modelName: string;
  effort: string | null;
  efforts?: string[];
  typed?: boolean;
  inDefault?: boolean;
}

export async function addCounselorConfig(db: D1Database, c: NewCounselor): Promise<string> {
  const id = await uniqueId(db, counselorIdBase(c.provider, c.model, c.effort));
  const last = await db.prepare("SELECT MAX(position) AS p FROM counselor_configs").first<{ p: number | null }>();
  const t = now();
  await db
    .prepare(
      "INSERT INTO counselor_configs (id, source, provider, key_id, model, model_name, effort, efforts, typed, position, in_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id, c.source, c.provider, c.keyId ?? null, c.model, c.modelName.slice(0, 100), c.effort, JSON.stringify(c.efforts ?? []), c.typed ? 1 : 0, (last?.p ?? 0) + 1, c.inDefault === false ? 0 : 1, t, t)
    .run();
  await recordConfigEvent(db, "counselor_added", id, { provider: c.provider, model: c.model, effort: c.effort, default: c.inDefault !== false, ...(c.typed ? { typed: true } : {}) });
  return id;
}

/** Changing the effort changes what the counselor is, so its id follows. Returns the new id. */
export async function setCounselorEffort(db: D1Database, id: string, effort: string | null): Promise<string | null> {
  const c = await getCounselorConfig(db, id);
  if (!c) return null;
  if (c.effort === effort) return id;
  const newId = await uniqueId(db, counselorIdBase(c.provider, c.model, effort), id);
  await db.prepare("UPDATE counselor_configs SET id = ?, effort = ?, updated_at = ? WHERE id = ?").bind(newId, effort, now(), id).run();
  await recordConfigEvent(db, "counselor_effort_changed", newId, { from: c.effort, to: effort, previous_id: id });
  return newId;
}

export async function setCounselorDefault(db: D1Database, id: string, inDefault: boolean): Promise<void> {
  const res = await db.prepare("UPDATE counselor_configs SET in_default = ?, updated_at = ? WHERE id = ?").bind(inDefault ? 1 : 0, now(), id).run();
  if (res.meta.changes) await recordConfigEvent(db, inDefault ? "counselor_joined_default" : "counselor_left_default", id);
}

/** Swaps a counselor with its neighbour above (-1) or below (+1). */
export async function moveCounselor(db: D1Database, id: string, direction: -1 | 1): Promise<void> {
  const all = await listCounselorConfigs(db);
  const i = all.findIndex((c) => c.id === id);
  if (i >= 0) await moveCounselorTo(db, id, i + 1 + direction, all);
}

/** Puts a counselor at a 1-based seat, shifting the others; out-of-range seats are ignored. */
export async function moveCounselorTo(db: D1Database, id: string, seat: number, all?: CounselorConfig[]): Promise<boolean> {
  const list = all ?? (await listCounselorConfigs(db));
  const i = list.findIndex((c) => c.id === id);
  const j = seat - 1;
  if (i < 0 || !Number.isInteger(seat) || j < 0 || j >= list.length || i === j) return false;
  // Renumber so positions are distinct even if older rows share one.
  const order = list.map((c) => c.id);
  order.splice(j, 0, ...order.splice(i, 1));
  await db.batch(order.map((cid, n) => db.prepare("UPDATE counselor_configs SET position = ? WHERE id = ?").bind(n + 1, cid)));
  await recordConfigEvent(db, "counselor_moved", id, { to: seat });
  return true;
}

/** Sets the whole order at once (a drag in the panel). False if `ids` isn't exactly the current counselors. */
export async function setCounselorOrder(db: D1Database, ids: string[]): Promise<boolean> {
  const current = (await listCounselorConfigs(db)).map((c) => c.id);
  if (ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every((id) => current.includes(id))) return false;
  if (ids.every((id, n) => id === current[n])) return true;
  await db.batch(ids.map((cid, n) => db.prepare("UPDATE counselor_configs SET position = ? WHERE id = ?").bind(n + 1, cid)));
  await recordConfigEvent(db, "counselors_reordered", "council", { order: ids });
  return true;
}

/**
 * How the default council is seated: "ordered" keeps the panel's order (the
 * first ready counselor that answers writes the synthesis; past the size limit
 * the top ones sit); "shuffled" draws a fresh random order for every council,
 * so the synthesis writer, and who sits, rotate.
 */
export type Seating = "ordered" | "shuffled";
const SEATING_KEY = "seating";

export async function getSeating(db: D1Database): Promise<Seating> {
  return (await db.prepare("SELECT value FROM settings WHERE key = ?").bind(SEATING_KEY).first<string>("value")) === "shuffled" ? "shuffled" : "ordered";
}

export async function setSeating(db: D1Database, seating: Seating): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(SEATING_KEY, seating, now())
    .run();
  await recordConfigEvent(db, "seating_changed", SEATING_KEY, { seating });
}

/** A uniformly random order (Fisher-Yates with crypto randomness). */
export function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export async function removeCounselorConfig(db: D1Database, id: string): Promise<void> {
  const res = await db.prepare("DELETE FROM counselor_configs WHERE id = ?").bind(id).run();
  if (res.meta.changes) await recordConfigEvent(db, "counselor_removed", id);
}

// ---------- API keys ----------

export async function listApiKeys(db: D1Database): Promise<ApiKeyInfo[]> {
  const { results } = await db
    .prepare("SELECT id, provider, label, hint, base_url, created_at FROM api_keys ORDER BY created_at")
    .all<{ id: string; provider: ApiProvider; label: string; hint: string; base_url: string | null; created_at: string }>();
  return results.map((r) => ({ id: r.id, provider: r.provider, label: r.label, hint: r.hint, baseUrl: r.base_url, createdAt: r.created_at }));
}

export async function addApiKey(
  db: D1Database,
  secret: string,
  k: { provider: ApiProvider; label: string; key: string; baseUrl?: string | null },
): Promise<string> {
  const id = crypto.randomUUID();
  const { ciphertext, iv } = await encryptSecret(secret, k.key);
  await db
    .prepare("INSERT INTO api_keys (id, provider, label, ciphertext, iv, hint, base_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, k.provider, k.label.slice(0, 60), ciphertext, iv, k.key ? k.key.slice(-4) : "", k.baseUrl ?? null, now())
    .run();
  await recordConfigEvent(db, "key_added", id, { provider: k.provider, label: k.label.slice(0, 60), ...(k.baseUrl ? { base_url: k.baseUrl } : {}) });
  return id;
}

/** Decrypts a saved key (and its base URL, for custom providers). */
export async function getApiCredential(db: D1Database, secret: string, id: string): Promise<ApiCredential | null> {
  const r = await db
    .prepare("SELECT ciphertext, iv, base_url FROM api_keys WHERE id = ?")
    .bind(id)
    .first<{ ciphertext: string; iv: string; base_url: string | null }>();
  if (!r) return null;
  return { key: await decryptSecret(secret, r.ciphertext, r.iv), baseUrl: r.base_url };
}

/** Removes a key and every counselor that used it. */
export async function removeApiKey(db: D1Database, id: string): Promise<void> {
  const users = await db.prepare("SELECT id FROM counselor_configs WHERE key_id = ?").bind(id).all<{ id: string }>();
  const res = await db.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  if (!res.meta.changes) return;
  await db.prepare("DELETE FROM counselor_configs WHERE key_id = ?").bind(id).run();
  await recordConfigEvent(db, "key_removed", id, { counselors_removed: users.results.map((u) => u.id) });
}

// ---------- runner tokens ----------

export async function createRunnerToken(db: D1Database, name: string): Promise<{ id: string; token: string }> {
  const id = crypto.randomUUID();
  const token = randomToken("ocr_");
  await db
    .prepare("INSERT INTO runner_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name.slice(0, 40), await sha256Hex(token), now())
    .run();
  await recordConfigEvent(db, "runner_token_created", id, { name: name.slice(0, 40) });
  return { id, token };
}

export async function listRunnerTokens(db: D1Database): Promise<RunnerTokenInfo[]> {
  const { results } = await db
    .prepare("SELECT id, name, created_at, revoked_at FROM runner_tokens ORDER BY created_at")
    .all<{ id: string; name: string; created_at: string; revoked_at: string | null }>();
  return results.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, revokedAt: r.revoked_at }));
}

export async function revokeRunnerToken(db: D1Database, id: string): Promise<void> {
  const res = await db.prepare("UPDATE runner_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), id).run();
  if (res.meta.changes) await recordConfigEvent(db, "runner_token_revoked", id);
}

/** The runner name for a panel-created token, or null. */
export async function runnerNameForToken(db: D1Database, token: string): Promise<string | null> {
  if (!token.startsWith("ocr_")) return null;
  const r = await db
    .prepare("SELECT name FROM runner_tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(await sha256Hex(token))
    .first<{ name: string }>();
  return r?.name ?? null;
}

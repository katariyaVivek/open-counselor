import {
  ExternalTokenError,
  getOAuthApi,
  OAuthProvider,
  type OAuthHelpers,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { parseSeekerTokens, safeEqual } from "./auth.js";
import { recordConfigEvent } from "./config-store.js";
import type { HubEnv } from "./env.js";
import { dayStart, findSeekerToken, SEEKER_TOKEN_PREFIX } from "./limits.js";

/**
 * The OAuth connector: lets Claude, ChatGPT, Codex, Antigravity and any MCP
 * client add the hub by URL and sign in, instead of copying tokens.
 *
 * @cloudflare/workers-oauth-provider implements the protocol (discovery
 * metadata, dynamic client registration, Client ID Metadata Documents, PKCE,
 * token and refresh endpoints) with its state in OAUTH_KV. The hub owns the
 * sign-in and consent page (/authorize, see panel/connect.ts): the owner
 * signs in with the panel token and names the agent the app will act as.
 * Tokens created in the panel, and the SEEKER_TOKENS secret, keep working.
 */

/** Every OAuth grant belongs to the hub's one owner. */
export const OWNER = "owner";
export const SCOPE = "council";
/** Dynamic registrations allowed per UTC day, so a flood can't use up the KV free tier. */
export const MAX_REGISTRATIONS_PER_DAY = 25;

export interface AgentProps {
  /** The seeker name recorded on cases, counted by limits. */
  seeker: string;
  /** Panel token id, for last-used tracking. */
  tokenId?: string;
}

type Handler = { fetch(request: Request, env: HubEnv, ctx: ExecutionContext): Promise<Response> };

function options(origin: string, env: HubEnv, api: Handler, app: Handler): OAuthProviderOptions<HubEnv> {
  const resource = `${origin}/mcp`;
  return {
    apiRoute: "/mcp",
    apiHandler: api,
    defaultHandler: app,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE],
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Open Counselor" },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60,
    // A connected app stays signed in while it's used; one idle for 90 days signs in again.
    refreshTokenTTL: 90 * 24 * 60 * 60,
    refreshTokenIdleTTL: 90 * 24 * 60 * 60,
    resolveExternalToken: async ({ token, env }) => {
      const props = await resolveToken(env, token);
      return props ? { props, audience: resource } : null;
    },
    // The callback gets no env; bindings are the same for every request in a Worker, so this one is used.
    clientRegistrationCallback: async ({ clientMetadata }) => registrationGate(env, clientMetadata),
  };
}

/** Panel tokens (ocs_...) and the SEEKER_TOKENS secret. Revoked or unknown tokens fail with a message saying what to do. */
async function resolveToken(env: HubEnv, token: string): Promise<AgentProps | null> {
  if (token.startsWith(SEEKER_TOKEN_PREFIX)) {
    const found = await findSeekerToken(env.DB, token);
    if (found) return { seeker: found.name, tokenId: found.id };
    throw new ExternalTokenError("invalid_token", {
      description: "Invalid or revoked token. The owner can create a new one in the panel (Connections, Agents), or connect this app by signing in.",
      statusCode: 401,
    });
  }
  const tokens = parseSeekerTokens(env.SEEKER_TOKENS);
  if (!tokens) return null;
  let seeker: string | null = null;
  // Compare against every token so timing doesn't reveal which one matched.
  for (const [t, name] of tokens) {
    if ((await safeEqual(token, t)) && seeker === null) seeker = name;
  }
  return seeker ? { seeker } : null;
}

const providers = new Map<string, OAuthProvider<HubEnv>>();

/** The provider for this hub's origin (the resource URL must name the origin clients use). */
export function oauthProvider(origin: string, env: HubEnv, api: Handler, app: Handler): OAuthProvider<HubEnv> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider(options(origin, env, api, app));
    providers.set(origin, p);
  }
  return p;
}

async function registrationGate(env: HubEnv, meta: Record<string, unknown>) {
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM config_events WHERE event = 'oauth_app_registered' AND created_at >= ?")
    .bind(dayStart())
    .first<number>("n");
  if ((today ?? 0) >= MAX_REGISTRATIONS_PER_DAY) {
    return { code: "access_denied", description: "This hub has had too many app registrations today. Try again tomorrow.", status: 429 };
  }
  const name = typeof meta.client_name === "string" ? meta.client_name.slice(0, 80) : "unnamed app";
  await recordConfigEvent(env.DB, "oauth_app_registered", name);
  return undefined;
}

/** The OAuth helpers (parse/consent/complete/grants) outside the provider's own request handling. */
export function oauthApi(env: HubEnv, origin: string): OAuthHelpers {
  const noop: Handler = { fetch: async () => new Response(null, { status: 404 }) };
  return getOAuthApi(options(origin, env, noop, noop), env);
}

// ---------- connected apps (what the panel shows) ----------

export interface ConnectedApp {
  clientId: string;
  agent: string;
  clientName: string;
  redirectHost: string;
  connectedAt: string;
  lastUsedAt: string | null;
}

export async function recordConnectedApp(db: D1Database, a: { clientId: string; agent: string; clientName: string; redirectHost: string }): Promise<void> {
  await db
    .prepare(
      `INSERT INTO connected_apps (client_id, agent, client_name, redirect_host, connected_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(client_id) DO UPDATE SET agent = ?2, client_name = ?3, redirect_host = ?4, connected_at = ?5, revoked_at = NULL`,
    )
    .bind(a.clientId, a.agent, a.clientName.slice(0, 80), a.redirectHost.slice(0, 200), new Date().toISOString())
    .run();
  await recordConfigEvent(db, "app_connected", a.agent, { app: a.clientName.slice(0, 80), returns_to: a.redirectHost.slice(0, 200) });
}

export async function agentForClient(db: D1Database, clientId: string): Promise<string | null> {
  return db.prepare("SELECT agent FROM connected_apps WHERE client_id = ?").bind(clientId).first<string>("agent");
}

/** Connected apps that still hold a grant, newest first. */
export async function listConnectedApps(env: HubEnv, origin: string): Promise<ConnectedApp[]> {
  const grants = await oauthApi(env, origin).listUserGrants(OWNER, { limit: 100 });
  const live = new Set(grants.items.map((g) => g.clientId));
  const { results } = await env.DB.prepare(
    "SELECT client_id, agent, client_name, redirect_host, connected_at, last_used_at FROM connected_apps WHERE revoked_at IS NULL ORDER BY connected_at DESC",
  ).all<{ client_id: string; agent: string; client_name: string; redirect_host: string; connected_at: string; last_used_at: string | null }>();
  return results
    .filter((r) => live.has(r.client_id))
    .map((r) => ({
      clientId: r.client_id,
      agent: r.agent,
      clientName: r.client_name,
      redirectHost: r.redirect_host,
      connectedAt: r.connected_at,
      lastUsedAt: r.last_used_at,
    }));
}

/** Signs an app out: revokes its grants (and their tokens) and marks it revoked. */
export async function disconnectApp(env: HubEnv, origin: string, clientId: string): Promise<boolean> {
  const api = oauthApi(env, origin);
  const grants = (await api.listUserGrants(OWNER, { limit: 100 })).items.filter((g) => g.clientId === clientId);
  for (const g of grants) await api.revokeGrant(g.id, OWNER);
  const res = await env.DB.prepare("UPDATE connected_apps SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), clientId)
    .run();
  if (grants.length || res.meta.changes) await recordConfigEvent(env.DB, "app_disconnected", clientId);
  return grants.length > 0 || res.meta.changes > 0;
}

/** Marks an app used, writing at most every five minutes. */
export async function touchConnectedApp(db: D1Database, clientId: string, at = new Date()): Promise<void> {
  const stale = new Date(at.getTime() - 5 * 60_000).toISOString();
  await db
    .prepare("UPDATE connected_apps SET last_used_at = ? WHERE client_id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
    .bind(at.toISOString(), clientId, stale)
    .run();
}

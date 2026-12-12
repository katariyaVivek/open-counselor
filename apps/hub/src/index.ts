import { createMcpHandler } from "agents/mcp/server";
import type { HubEnv } from "./env.js";
import { touchSeekerToken } from "./limits.js";
import { MCP_MAX_BODY } from "./limits-mcp.js";
import { createServer } from "./mcp.js";
import { oauthProvider, touchConnectedApp, type AgentProps } from "./oauth.js";
import { handleConnect } from "./panel/connect.js";
import { installScript } from "./install-script.js";
import { handlePanel } from "./panel/routes.js";
// The built runner, served for one-command installs on a runner machine.
import runnerScript from "../../runner/release/open-counselor-runner.mjs.txt";

// Export only the default handler and Durable Object classes from this module:
// workerd treats every named export as an entrypoint, and any other value
// (a constant, a helper) stops `wrangler dev` from starting.
export { RunnerHub } from "./runners.js";
export { CouncilSession } from "./session.js";

const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

/** A request over the SDK's limit, answered here so the seeker learns why and what to do instead. */
function tooLarge(bytes: number): Response {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  const message =
    `Request too large: ${mb(bytes)}; a call can be at most ${mb(MCP_MAX_BODY)}. Images sent inline as base64 ` +
    "count against it: send big images as pack.media url (an https link the hub fetches), or crop them, scale them " +
    "down or save them as JPEG or WebP.";
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }, { status: 413 });
}

type Ctx = ExecutionContext & { props?: AgentProps; auth?: { clientId?: string } };

/** /mcp, reached only with a valid token: an OAuth access token or a panel token. */
const api = {
  async fetch(request: Request, env: HubEnv, ctx: Ctx): Promise<Response> {
    if (ctx.props?.tokenId) ctx.waitUntil(touchSeekerToken(env.DB, ctx.props.tokenId).catch(() => {}));
    else if (ctx.auth?.clientId) ctx.waitUntil(touchConnectedApp(env.DB, ctx.auth.clientId).catch(() => {}));
    const length = Number(request.headers.get("content-length") ?? 0);
    if (request.method === "POST" && length > MCP_MAX_BODY) return tooLarge(length);
    // The MCP handler exposes ctx.props to tools via getMcpAuthContext().
    return mcpHandler(request, env, ctx);
  },
};

/** Everything else: health, runner install and socket, the panel, and the OAuth sign-in page. */
const app = {
  async fetch(request: Request, env: HubEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "open-counselor-hub" });
    }

    if (url.pathname === "/runner.mjs" && request.method === "GET") {
      return new Response(runnerScript, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" },
      });
    }

    if (url.pathname === "/install.sh" && request.method === "GET") {
      return new Response(installScript(url.origin), {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" },
      });
    }

    if (url.pathname === "/runner") {
      // Runners authenticate inside the socket (first message), since WebSocket
      // clients can't always set headers.
      return env.RUNNERS.get(env.RUNNERS.idFromName("default")).fetch(request);
    }

    if (url.pathname === "/authorize" || url.pathname === "/authorize/login") return handleConnect(request, env);
    if (url.pathname === "/") return Response.redirect(`${url.origin}/panel`, 302);
    if (url.pathname === "/panel" || url.pathname.startsWith("/panel/")) return handlePanel(request, env);

    return new Response("Not found", { status: 404 });
  },
};

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

export default {
  async fetch(request: Request, env: HubEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // OAuth resource and issuer URLs must be https (plain http only on loopback, for wrangler dev).
    if (url.protocol === "http:" && !LOOPBACK.test(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    return oauthProvider(url.origin, env, api, app).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<HubEnv>;

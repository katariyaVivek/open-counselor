import { createMcpHandler } from "agents/mcp/server";
import { authenticate } from "./auth.js";
import { touchSeekerToken } from "./limits.js";
import type { HubEnv } from "./env.js";
import { createServer } from "./mcp.js";
import { installScript } from "./install-script.js";
import { handlePanel } from "./panel/routes.js";
// The built runner, served for one-command installs on a runner machine.
import runnerScript from "../../runner/release/open-counselor-runner.mjs.txt";

export { RunnerHub } from "./runners.js";
export { CouncilSession } from "./session.js";

const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request: Request, env: HubEnv, ctx: ExecutionContext): Promise<Response> {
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

    if (url.pathname === "/") return Response.redirect(`${url.origin}/panel`, 302);
    if (url.pathname === "/panel" || url.pathname.startsWith("/panel/")) return handlePanel(request, env);

    if (url.pathname === "/mcp") {
      // Let CORS preflight through to the MCP handler; everything else needs a token.
      if (request.method !== "OPTIONS") {
        const auth = await authenticate(request, env.DB, env.SEEKER_TOKENS);
        if (!auth.ok) {
          return Response.json({ error: auth.message }, { status: auth.status, headers: { "www-authenticate": "Bearer" } });
        }
        if (auth.tokenId) ctx.waitUntil(touchSeekerToken(env.DB, auth.tokenId).catch(() => {}));
        // The MCP handler exposes ctx.props to tools via getMcpAuthContext().
        const authedCtx = {
          waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
          passThroughOnException: () => ctx.passThroughOnException(),
          props: { seeker: auth.seeker },
        } as unknown as ExecutionContext;
        return mcpHandler(request, env, authedCtx);
      }
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<HubEnv>;

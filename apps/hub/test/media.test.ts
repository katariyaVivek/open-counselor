import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports, env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { apiCounselor } from "../src/counselors/providers.js";
import { toGeminiRequest } from "../src/counselors/gemini.js";
import { resolveMedia } from "../src/media.js";
import type { CouncilSession } from "../src/session.js";
import { TEST_TOKEN } from "./constants.js";
import { panel } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;
const hub = (exports as unknown as { default: { fetch: typeof fetch } }).default;
const sessionStub = (id: string) => {
  const ns = (env as unknown as { SESSIONS: DurableObjectNamespace<CouncilSession> }).SESSIONS;
  return ns.get(ns.idFromName(id));
};

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const GIF = "R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

async function connect() {
  const transport = new StreamableHTTPClientTransport(new URL("http://hub.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "test-seeker", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

type Structured = {
  session_id: string;
  status: string;
  opinions: Array<{ counselor: string; kind: string; content: string }>;
  synthesis: { moderator: string; content: string } | null;
  pack: { media?: Array<{ name: string; mimeType: string; bytes: number; sha256: string; caption?: string }> } | null;
};

const uiBug = {
  kind: "bug",
  title: "Login page renders blank in Safari",
  problem: "After the redirect from the identity provider, Safari shows a blank page instead of the dashboard; Chrome works. Users on iPads can't log in at all.",
  attempts: "Cleared cookies, disabled extensions, reproduced on two Macs.",
  evidence: "Console: Refused to execute script from '/app.js' because its MIME type ('text/html') is not executable.",
  question: "What is serving HTML for /app.js only in Safari, and where should we look first?",
  wait_seconds: 20,
};

const text = (res: { content: unknown }) => (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");

describe("media in cases", () => {
  it("shows images to every counselor and the moderator, keeps only a manifest, and lists it for seeker and owner", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: {
        ...uiBug,
        counselors: ["mock-a", "mock-b"],
        pack: {
          media: [
            { name: "safari-blank.png", data: PNG, caption: "what Safari shows after login" },
            { data: `data:image/gif;base64,${GIF}`, caption: "network panel" },
          ],
        },
      },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    for (const o of s.opinions) expect(o.content).toContain("I saw 2 image(s): safari-blank.png, image-2.gif.");
    expect(s.synthesis?.content).toContain("I saw 2 image(s)");
    expect(s.pack?.media).toEqual([
      { name: "safari-blank.png", mimeType: "image/png", bytes: 70, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), caption: "what Safari shows after login" },
      { name: "image-2.gif", mimeType: "image/gif", bytes: 37, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), caption: "network panel" },
    ]);
    expect(text(res)).toContain("Shared with the council: 2 image(s): safari-blank.png, image-2.gif (content not stored)");

    const row = await db
      .prepare("SELECT c.brief_json, c.manifest FROM cases c JOIN sessions s ON s.case_id = c.id WHERE s.id = ?")
      .bind(s.session_id)
      .first<{ brief_json: string; manifest: string }>();
    expect(row!.brief_json + row!.manifest).not.toContain(PNG.slice(0, 40));
    expect(await sessionStub(s.session_id).holdsPack()).toBe(true);

    const page = await (await (await panel()).get(`/panel/s/${s.session_id}`)).text();
    expect(page).toContain("Images shared with the council");
    expect(page).toContain("safari-blank.png");
    expect(page).toContain("what Safari shows after login");
    expect(page).not.toContain(PNG.slice(0, 40));

    // A follow-up with another screenshot: counselors see both rounds' images.
    const follow = await client.callTool({
      name: "follow_up",
      arguments: {
        session_id: s.session_id,
        notes: "Here is the response for /app.js in Safari, which the council asked for.",
        pack: { media: [{ name: "app-js-response.png", data: PNG }] },
        wait_seconds: 20,
      },
    });
    const f = follow.structuredContent as Structured;
    const round2 = f.opinions.filter((o) => o.content.includes("Round 2"));
    expect(round2.length).toBe(2);
    for (const o of round2) expect(o.content).toContain("I saw 3 image(s): safari-blank.png, image-2.gif, app-js-response.png.");
  });

  it("asks a model that refuses images again without them, telling it so, and records that", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: { ...uiBug, counselors: ["mock-blind", "mock-a"], pack: { media: [{ name: "safari-blank.png", data: PNG }] } },
    });
    const s = res.structuredContent as Structured;
    const blind = s.opinions.find((o) => o.counselor === "mock-blind")!;
    expect(blind.kind).toBe("opinion");
    expect(blind.content).toContain("I couldn't see the images.");
    expect(blind.content).not.toContain("I saw");
    expect(s.opinions.find((o) => o.counselor === "mock-a")!.content).toContain("I saw 1 image(s)");
    const event = await db
      .prepare("SELECT detail FROM session_events WHERE session_id = ? AND event = 'media_skipped'")
      .bind(s.session_id)
      .first<string>("detail");
    expect(event).toContain("mock-blind failed with the image(s)");
  });

  it("takes inline images up to what one call can carry, and says to use url beyond that", async () => {
    const client = await connect();
    // PNG signature plus padding: 1.4 MB each, so two are about 3.7 MB of base64.
    const big = (n: number, size: number) => ({ name: `big-${n}.png`, data: "iVBORw0KGgoA".padEnd(4 * Math.ceil(size / 3), "A") });
    const res = await client.callTool({ name: "convene", arguments: { ...uiBug, counselors: ["mock-a"], pack: { media: [big(1, 1_400_000), big(2, 1_400_000)] } } });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    expect(s.opinions[0].content).toContain("I saw 2 image(s)");

    const tooBig = client.callTool({ name: "convene", arguments: { ...uiBug, counselors: ["mock-a"], pack: { media: [big(1, 1_900_000), big(2, 1_900_000)] } } });
    await expect(tooBig).rejects.toThrow(/Request too large: 4\.\d MB; a call can be at most 4\.0 MB[\s\S]*pack\.media url/);
  });

  it("sends back images that aren't images, or are given twice over, without calling the council", async () => {
    const client = await connect();
    const before = await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n");
    const res = await client.callTool({
      name: "convene",
      arguments: {
        ...uiBug,
        pack: {
          media: [
            { name: "page.png", data: btoa("<svg onload=alert(1)>") },
            { name: "both.png", data: PNG, url: "https://example.com/x.png" },
            { name: "insecure.png", url: "http://example.com/x.png" },
          ],
        },
      },
    });
    expect(res.isError).toBe(true);
    const msg = text(res);
    expect(msg).toContain("page.png: the data isn't a PNG, JPEG, WebP or GIF image.");
    expect(msg).toContain("image 2 (both.png): give either data or url, not both.");
    expect(msg).toContain("image 3 (insecure.png): url must be https.");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n")).toBe(before);
  });
});

describe("fetching media by URL", () => {
  it("fetches https images, names them from the URL and records the source without its query string", async () => {
    const seen: string[] = [];
    const fake = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("missing")) return new Response("nope", { status: 404 });
      if (url.includes("huge")) return new Response("x", { headers: { "content-length": "9000000" } });
      return new Response(bytes(PNG), { headers: { "content-type": "application/octet-stream" } });
    }) as typeof fetch;
    const { media, issues } = await resolveMedia(
      [
        { url: "https://ci.example.com/artifacts/run%2042/screen.png?X-Amz-Signature=abcdef", caption: "CI screenshot" },
        { url: "https://ci.example.com/missing.png" },
        { name: "big.png", url: "https://ci.example.com/huge.png" },
      ],
      fake,
    );
    expect(media).toEqual([
      { name: "screen.png", mimeType: "image/png", data: PNG, caption: "CI screenshot", source: "https://ci.example.com/artifacts/run%2042/screen.png" },
    ]);
    expect(issues).toEqual([
      "image 2: couldn't fetch it from ci.example.com: HTTP 404. Send the image as data instead, or a URL the hub can reach.",
      "image 3 (big.png): couldn't fetch it from ci.example.com: it is 9.0 MB; at most 2.0 MB. Send the image as data instead, or a URL the hub can reach.",
    ]);
    expect(seen[0]).toContain("X-Amz-Signature");
  });
});

describe("adapters send images natively", () => {
  const messages = [
    { role: "system" as const, content: "rules" },
    { role: "user" as const, content: "the case", images: [{ name: "a.png", mimeType: "image/png", data: PNG }] },
  ];

  it("gives Gemini inline image data", () => {
    expect(toGeminiRequest(messages).contents[0].parts).toEqual([{ text: "the case" }, { inlineData: { mimeType: "image/png", data: PNG } }]);
  });

  it("gives OpenAI-compatible APIs image_url parts", async () => {
    let body: { messages: Array<{ role: string; content: unknown }> } | undefined;
    const fake = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: "Looks like a CDN rewrite." } }] });
    }) as typeof fetch;
    const c = apiCounselor(
      { id: "gpt", provider: "openai", model: "gpt-6", label: "gpt-6" },
      { getCredential: async () => ({ key: "sk-test", baseUrl: null }), fetchImpl: fake },
    );
    expect((await c.respond(messages, AbortSignal.timeout(5000))).text).toBe("Looks like a CDN rewrite.");
    expect(body!.messages[0]).toEqual({ role: "system", content: "rules" });
    expect(body!.messages[1].content).toEqual([
      { type: "text", text: "the case" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
    ]);
  });
});

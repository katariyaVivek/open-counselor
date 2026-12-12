import { API_MODEL_ID, MODEL_SLUG } from "@open-counselor/core";
import { describe, expect, it } from "vitest";
import { geminiCounselor, toGeminiRequest } from "../src/counselors/gemini.js";
import { listProviderModels, WORKERS_AI_FALLBACK } from "../src/counselors/providers.js";
import { extractWorkersAiText, workersAiCounselorId } from "../src/counselors/workers-ai.js";

const signal = () => AbortSignal.timeout(5000);

describe("gemini adapter", () => {
  it("maps system and chat messages", () => {
    const body = toGeminiRequest([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "be brief" }] });
    expect(body.contents.map((c) => c.role)).toEqual(["user", "model"]);
  });

  it("sends the key in a header and skips thought parts", async () => {
    let seen: Request | undefined;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Request(input, init);
      return Response.json({
        candidates: [{ content: { parts: [{ text: "thinking...", thought: true }, { text: "Use Redis." }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
      });
    }) as typeof fetch;
    const reply = await geminiCounselor("k-123", "gemini-flash-latest", fakeFetch).respond(
      [{ role: "user", content: "q" }],
      signal(),
    );
    expect(reply.text).toBe("Use Redis.");
    expect(reply.usage).toEqual({ inputTokens: 10, outputTokens: 3 });
    expect(seen?.headers.get("x-goog-api-key")).toBe("k-123");
    expect(seen?.url).not.toContain("k-123");
  });

  it("reports API errors without leaking the key", async () => {
    const fakeFetch = (async () =>
      Response.json({ error: { message: "quota exceeded" } }, { status: 429 })) as unknown as typeof fetch;
    await expect(
      geminiCounselor("secret-key", "m", fakeFetch).respond([{ role: "user", content: "q" }], signal()),
    ).rejects.toThrow(/429: quota exceeded/);
  });
});

describe("workers-ai adapter", () => {
  it("derives counselor ids from model names", () => {
    expect(workersAiCounselorId("@cf/qwen/qwen3-30b-a3b-fp8")).toBe("qwen3-30b-a3b-fp8");
  });

  it("extracts text from the response shapes models use", () => {
    expect(extractWorkersAiText({ response: "a" })).toBe("a");
    expect(extractWorkersAiText({ choices: [{ message: { content: "b" } }] })).toBe("b");
    expect(extractWorkersAiText({ result: { response: "c" } })).toBe("c");
    expect(extractWorkersAiText(null)).toBe("");
    // Reasoning models that run out of tokens return null content.
    expect(extractWorkersAiText({ choices: [{ message: { content: null, reasoning: "..." }, finish_reason: "length" }] })).toBe("");
  });
});

describe("model lists come from the provider", () => {
  const catalog = [
    { name: "@cf/zai-org/glm-9", description: "Brand new", tags: [], properties: [{ property_id: "require_workers_paid", value: "true" }] },
    { name: "@cf/meta/llama-guard-3-8b", tags: ["moderation", "safety"], properties: [] },
    { name: "@cf/qwen/qwen3.8-27b", tags: [], properties: [{ property_id: "reasoning", value: "true" }] },
  ];

  it("lists Workers AI models from Cloudflare's catalog, without moderation classifiers", async () => {
    const asked: unknown[] = [];
    const ai = { models: async (params: unknown) => (asked.push(params), catalog) } as unknown as Ai;
    expect(await listProviderModels("workers-ai", null, fetch, null, ai)).toEqual([
      { slug: "@cf/zai-org/glm-9", name: "glm-9 (Workers Paid plan)", description: "Brand new", efforts: [] },
      { slug: "@cf/qwen/qwen3.8-27b", name: "qwen3.8-27b", description: undefined, efforts: [] },
    ]);
    expect(asked).toEqual([{ task: "Text Generation", per_page: 100 }]);
  });

  it("accepts Workers AI's @cf ids for API models only", () => {
    expect(API_MODEL_ID.test("@cf/openai/gpt-oss-120b")).toBe(true);
    expect(MODEL_SLUG.test("@cf/openai/gpt-oss-120b")).toBe(false); // never on a command line
    expect(API_MODEL_ID.test("-rf")).toBe(false);
  });

  it("falls back to a short list when the catalog can't be read", async () => {
    const broken = { models: async () => { throw new Error("catalog down"); } } as unknown as Ai;
    expect(await listProviderModels("workers-ai", null, fetch, null, broken)).toBe(WORKERS_AI_FALLBACK);
    expect(await listProviderModels("workers-ai", null, fetch, null, {} as Ai)).toBe(WORKERS_AI_FALLBACK);
  });

  it("keeps OpenAI models with names it has never seen, dropping only what can't chat", async () => {
    const ids = ["gpt-4o", "zeta-1", "o9-mini", "text-embedding-4", "gpt-7-codex", "gpt-6-pro", "gpt-realtime-2", "tts-2", "gpt-image-3", "gpt-7.1"];
    const fake = (async () => Response.json({ data: ids.map((id) => ({ id })) })) as unknown as typeof fetch;
    const models = await listProviderModels("openai", "sk-test", fake);
    expect(models.map((m) => m.slug)).toEqual(["zeta-1", "o9-mini", "gpt-7.1", "gpt-4o"]);
    expect(Object.fromEntries(models.map((m) => [m.slug, m.efforts.length > 0]))).toEqual({ "zeta-1": true, "o9-mini": true, "gpt-7.1": true, "gpt-4o": false });
  });

  it("keeps Gemini API text models outside the gemini family, gemini first", async () => {
    const models = [
      { name: "models/gemma-4-27b-it", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-4-pro", supportedGenerationMethods: ["generateContent"], thinking: true },
      { name: "models/gemini-4-flash-image", supportedGenerationMethods: ["generateContent"] },
      { name: "models/imagen-5", supportedGenerationMethods: ["predict"] },
    ];
    const fake = (async () => Response.json({ models })) as unknown as typeof fetch;
    const list = await listProviderModels("gemini", "AIza-test", fake);
    expect(list.map((m) => [m.slug, m.efforts])).toEqual([
      ["gemini-4-pro", ["low", "high"]],
      ["gemma-4-27b-it", []],
    ]);
  });
});

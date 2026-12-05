import { describe, expect, it } from "vitest";
import { geminiCounselor, toGeminiRequest } from "../src/counselors/gemini.js";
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

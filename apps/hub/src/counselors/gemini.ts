import type { ChatMessage, Counselor, CounselorReply } from "@open-counselor/core";

const API = "https://generativelanguage.googleapis.com/v1beta/models";

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { message?: string };
}

/** Converts chat messages into a Gemini generateContent request body (images as inline data). */
export function toGeminiRequest(messages: ChatMessage[]) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }, ...(m.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } }))],
      })),
  };
}

export function geminiCounselor(apiKey: string, model: string, fetchImpl: typeof fetch = fetch): Counselor {
  return {
    id: "gemini",
    adapter: "gemini-api",
    model,
    async respond(messages: ChatMessage[], signal: AbortSignal): Promise<CounselorReply> {
      const res = await fetchImpl(`${API}/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(toGeminiRequest(messages)),
        signal,
      });
      const body = (await res.json().catch(() => ({}))) as GeminiResponse;
      if (!res.ok) {
        // Never echo request headers: the message must not contain the key.
        throw new Error(`Gemini API ${res.status}: ${body.error?.message ?? res.statusText}`);
      }
      const parts = body.candidates?.[0]?.content?.parts ?? [];
      const text = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();
      if (!text) {
        throw new Error(`Gemini returned no text (finishReason: ${body.candidates?.[0]?.finishReason ?? "unknown"})`);
      }
      return {
        text,
        model,
        usage: {
          inputTokens: body.usageMetadata?.promptTokenCount,
          outputTokens: body.usageMetadata?.candidatesTokenCount,
        },
      };
    },
  };
}

import { stripReasoning, type ChatMessage, type Counselor, type CounselorReply } from "@open-counselor/core";

type AiRunner = { run(model: string, input: Record<string, unknown>): Promise<unknown> };

/** Counselor id from a model name: "@cf/qwen/qwen3-30b-a3b-fp8" -> "qwen3-30b-a3b-fp8". */
export function workersAiCounselorId(model: string): string {
  return model.split("/").pop() || model;
}

/** Workers AI models answer in a few shapes depending on the model family. */
export function extractWorkersAiText(result: unknown): string {
  const r = result as Record<string, any> | null;
  if (!r) return "";
  if (typeof r.response === "string") return r.response;
  if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
  const choice = r.choices?.[0];
  if (typeof choice?.message?.content === "string") return choice.message.content;
  if (typeof choice?.text === "string") return choice.text;
  if (typeof r.result?.response === "string") return r.result.response;
  return "";
}

export function workersAiCounselor(ai: Ai, model: string): Counselor {
  return {
    id: workersAiCounselorId(model),
    adapter: "workers-ai",
    model,
    async respond(messages: ChatMessage[], signal: AbortSignal): Promise<CounselorReply> {
      const run = (ai as unknown as AiRunner).run(model, { messages, max_tokens: 2048 });
      const result = await abortable(run, signal);
      const text = stripReasoning(extractWorkersAiText(result));
      if (!text) throw new Error(`Workers AI model ${model} returned no text`);
      const usage = (result as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage;
      return {
        text,
        model,
        usage: usage ? { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } : undefined,
      };
    },
  };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

import { API_MODEL_ID, stripReasoning, toOpenAiMessages, type ChatMessage, type CliModel, type Counselor, type CounselorReply } from "@open-counselor/core";

export const MAX_TOKENS = 6000;

type CatalogEntry = { name?: unknown; description?: unknown; tags?: unknown; properties?: Array<{ property_id?: unknown; value?: unknown }> };
type AiCatalog = { models?(params?: Record<string, unknown>): Promise<unknown> };

/**
 * Text models from Cloudflare's live catalog (the binding's `models()`), so a
 * model Cloudflare adds shows up without a hub update. Classifiers tagged as
 * moderation are left out; paid-plan models say so. Null if the catalog can't
 * be read.
 */
export async function listWorkersAiModels(ai: Ai): Promise<CliModel[] | null> {
  const catalog = ai as unknown as AiCatalog;
  if (typeof catalog.models !== "function") return null;
  let list: unknown;
  try {
    list = await catalog.models({ task: "Text Generation", per_page: 100 });
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const out: CliModel[] = [];
  for (const m of list as CatalogEntry[]) {
    const slug = typeof m?.name === "string" ? m.name : "";
    if (!API_MODEL_ID.test(slug) || out.some((x) => x.slug === slug)) continue;
    const tags = Array.isArray(m.tags) ? m.tags.map(String) : [];
    if (tags.includes("moderation")) continue;
    const props = new Map((Array.isArray(m.properties) ? m.properties : []).map((p) => [String(p?.property_id), p?.value]));
    const paid = String(props.get("require_workers_paid")) === "true";
    out.push({
      slug,
      name: `${workersAiCounselorId(slug)}${paid ? " (Workers Paid plan)" : ""}`,
      description: typeof m.description === "string" ? m.description.slice(0, 200) : undefined,
      efforts: [],
    });
  }
  return out.length ? out : null;
}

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
      // Reasoning models spend part of max_tokens thinking before they answer,
      // so the budget is generous; only tokens actually generated are billed.
      const run = (ai as unknown as AiRunner).run(model, { messages: toOpenAiMessages(messages), max_tokens: MAX_TOKENS });
      const result = await abortable(run, signal);
      const text = stripReasoning(extractWorkersAiText(result));
      if (!text) {
        const finish = (result as { choices?: Array<{ finish_reason?: string }> })?.choices?.[0]?.finish_reason;
        throw new Error(
          finish === "length"
            ? `Workers AI model ${model} used its whole token budget before answering (likely reasoning too long)`
            : `Workers AI model ${model} returned no text (finish_reason: ${finish ?? "unknown"})`,
        );
      }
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

import type { ChatMessage, CliModel, Counselor, CounselorReply } from "@open-counselor/core";
import { stripReasoning } from "@open-counselor/core";
import type { ApiProvider } from "../config-store.js";
import { toGeminiRequest } from "./gemini.js";
import { workersAiCounselor } from "./workers-ai.js";

/**
 * API-based counselors added from the panel: list a provider's models with a
 * saved key, and answer through the provider's HTTP API. Errors never include
 * request headers, so keys can't end up in records.
 */

export interface ProviderInfo {
  id: ApiProvider;
  name: string;
  needsKey: boolean;
  keyUrl?: string;
  keyHint: string;
}

export const PROVIDERS: Record<ApiProvider, ProviderInfo> = {
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    needsKey: true,
    keyUrl: "https://aistudio.google.com/apikey",
    keyHint: "Free key from Google AI Studio",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    needsKey: true,
    keyUrl: "https://openrouter.ai/settings/keys",
    keyHint: "Many models, including free ones",
  },
  openai: {
    id: "openai",
    name: "OpenAI API",
    needsKey: true,
    keyUrl: "https://platform.openai.com/api-keys",
    keyHint: "Pay-as-you-go API credits (separate from ChatGPT)",
  },
  "workers-ai": {
    id: "workers-ai",
    name: "Cloudflare Workers AI",
    needsKey: false,
    keyHint: "Open models on Cloudflare's free daily allocation; no key",
  },
};

/** Suggestions for Workers AI, which has no model-listing call on the binding. */
export const WORKERS_AI_SUGGESTIONS: CliModel[] = [
  { slug: "@cf/openai/gpt-oss-120b", name: "gpt-oss-120b", efforts: [] },
  { slug: "@cf/qwen/qwen3.8-27b", name: "Qwen 3.8 27B", efforts: [] },
  { slug: "@cf/meta/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout", efforts: [] },
  { slug: "@cf/mistralai/mistral-small-3.1-24b-instruct", name: "Mistral Small 3.1", efforts: [] },
];

const OPENAI_COMPAT: Record<"openrouter" | "openai", string> = {
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
};

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";

async function readJson(res: Response): Promise<any> {
  return res.json().catch(() => ({}));
}

function apiError(provider: string, res: Response, body: any): Error {
  const msg = body?.error?.message ?? body?.error ?? body?.message ?? res.statusText;
  return new Error(`${PROVIDERS[provider as ApiProvider]?.name ?? provider} ${res.status}: ${String(typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 300)}`);
}

/** Models a key can use, most useful first. Throws with the provider's message if the key is bad. */
export async function listProviderModels(provider: ApiProvider, key: string | null, fetchImpl: typeof fetch = fetch): Promise<CliModel[]> {
  if (provider === "workers-ai") return WORKERS_AI_SUGGESTIONS;
  if (!key) throw new Error("This provider needs an API key.");

  if (provider === "gemini") {
    const res = await fetchImpl(`${GEMINI_API}/models?pageSize=1000`, { headers: { "x-goog-api-key": key } });
    const body = await readJson(res);
    if (!res.ok) throw apiError(provider, res, body);
    type M = { name?: string; displayName?: string; description?: string; supportedGenerationMethods?: string[]; thinking?: boolean };
    return ((body.models ?? []) as M[])
      .filter((m) => m.name?.startsWith("models/gemini") && m.supportedGenerationMethods?.includes("generateContent"))
      .filter((m) => !/(embedding|tts|image|audio|live|robotics)/.test(m.name ?? ""))
      .map((m) => ({
        slug: m.name!.replace(/^models\//, ""),
        name: m.displayName ?? m.name!,
        description: m.description?.slice(0, 200),
        efforts: m.thinking ? ["low", "high"] : [],
      }))
      .sort((a, b) => b.slug.localeCompare(a.slug, "en", { numeric: true }));
  }

  const res = await fetchImpl(`${OPENAI_COMPAT[provider]}/models`, { headers: { authorization: `Bearer ${key}` } });
  const body = await readJson(res);
  if (!res.ok) throw apiError(provider, res, body);
  type M = { id?: string; name?: string; description?: string; supported_parameters?: string[]; pricing?: { prompt?: string; completion?: string } };
  const list = (body.data ?? []) as M[];
  if (provider === "openrouter") {
    // OpenRouter lists models without checking the key, so check it separately.
    const check = await fetchImpl(`${OPENAI_COMPAT.openrouter}/key`, { headers: { authorization: `Bearer ${key}` } });
    if (!check.ok) throw apiError(provider, check, await readJson(check));
    const free = (m: M) => m.pricing?.prompt === "0" && m.pricing?.completion === "0";
    return list
      .filter((m) => m.id)
      .map((m) => ({
        slug: m.id!,
        name: `${m.name ?? m.id}${free(m) ? " (free)" : ""}`,
        description: m.description?.slice(0, 200),
        efforts: m.supported_parameters?.includes("reasoning") ? ["low", "medium", "high"] : [],
      }));
  }
  return list
    .map((m) => m.id!)
    .filter((id) => id && /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|tts|transcribe|image|search|embedding|instruct)/.test(id))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((id) => ({ slug: id, name: id, efforts: /^(o\d|gpt-[5-9])/.test(id) ? ["low", "medium", "high"] : [] }));
}

export interface ApiCounselorSpec {
  id: string;
  provider: ApiProvider;
  model: string;
  effort?: string | null;
  label: string;
}

/** A counselor answering through a provider API. `getKey` is called per answer, so keys are decrypted only when needed. */
export function apiCounselor(
  spec: ApiCounselorSpec,
  deps: { getKey: () => Promise<string | null>; ai?: Ai; fetchImpl?: typeof fetch },
): Counselor {
  const fetchImpl = deps.fetchImpl ?? fetch;
  return {
    id: spec.id,
    adapter: spec.provider,
    model: spec.label,
    async respond(messages: ChatMessage[], signal: AbortSignal): Promise<CounselorReply> {
      if (spec.provider === "workers-ai") {
        if (!deps.ai) throw new Error("Workers AI is not available on this hub");
        const reply = await workersAiCounselor(deps.ai, spec.model).respond(messages, signal);
        return { ...reply, model: spec.label };
      }
      const key = await deps.getKey();
      if (!key) throw new Error(`the API key for ${spec.id} was removed`);

      if (spec.provider === "gemini") {
        const thinkingConfig = spec.effort
          ? /^gemini-2\./.test(spec.model)
            ? { thinkingBudget: spec.effort === "high" ? 24_576 : 1024 }
            : { thinkingLevel: spec.effort }
          : undefined;
        const res = await fetchImpl(`${GEMINI_API}/models/${encodeURIComponent(spec.model)}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ ...toGeminiRequest(messages), ...(thinkingConfig ? { generationConfig: { thinkingConfig } } : {}) }),
          signal,
        });
        const body = await readJson(res);
        if (!res.ok) throw apiError("gemini", res, body);
        const parts: Array<{ text?: string; thought?: boolean }> = body.candidates?.[0]?.content?.parts ?? [];
        const text = parts.filter((p) => !p.thought && typeof p.text === "string").map((p) => p.text).join("").trim();
        if (!text) throw new Error(`Gemini returned no text (finishReason: ${body.candidates?.[0]?.finishReason ?? "unknown"})`);
        return {
          text,
          model: spec.label,
          usage: { inputTokens: body.usageMetadata?.promptTokenCount, outputTokens: body.usageMetadata?.candidatesTokenCount },
        };
      }

      const payload: Record<string, unknown> = { model: spec.model, messages };
      if (spec.effort) {
        if (spec.provider === "openrouter") payload.reasoning = { effort: spec.effort };
        else payload.reasoning_effort = spec.effort;
      }
      const res = await fetchImpl(`${OPENAI_COMPAT[spec.provider]}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
          ...(spec.provider === "openrouter" ? { "x-title": "Open Counselor" } : {}),
        },
        body: JSON.stringify(payload),
        signal,
      });
      const body = await readJson(res);
      if (!res.ok) throw apiError(spec.provider, res, body);
      const choice = body.choices?.[0];
      const text = stripReasoning(String(choice?.message?.content ?? "")).trim();
      if (!text) throw new Error(`${PROVIDERS[spec.provider].name} returned no text (finish_reason: ${choice?.finish_reason ?? "unknown"})`);
      return {
        text,
        model: spec.label,
        usage: body.usage ? { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens } : undefined,
      };
    },
  };
}

import type { ChatMessage, Counselor } from "@open-counselor/core";

/**
 * Deterministic counselors for tests and local development. Enabled only when
 * ENABLE_MOCK_COUNSELORS is "true"; never part of a real council by accident.
 */
export function mockCounselors(): Counselor[] {
  const make = (id: string, stance: string): Counselor => ({
    id,
    adapter: "mock",
    model: `mock/${id}`,
    async respond(messages: ChatMessage[]) {
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      const isSynthesis = messages.some((m) => m.content.includes("moderator of an Open Counselor council"));
      const title = /# Case: (.*)/.exec(user)?.[1] ?? "untitled";
      const files = [...user.matchAll(/<file path="([^"]+)" lines="(\d+)-/g)].map((m) => `${m[1]}:${m[2]}`);
      const cites = files.length ? ` I read ${files.length} shared file(s), see ${files[0]}.` : "";
      // Follow-up rounds: say what was seen, so tests can check each counselor got the right context.
      const round = /(?:This is round|in round) (\d+)/.exec(messages[0]?.content ?? "")?.[1];
      const seen = round
        ? ` Round ${round}:${user.includes("<synthesis>") ? " read the last synthesis;" : ""}${
            user.includes("<your-last-answer>") ? " built on my last answer;" : ""
          }${user.includes("### Evidence") ? ` evidence starts "${/### Evidence[^\n]*\n(.*)/.exec(user)?.[1].slice(0, 40)}";` : ""}${
            user.includes("no longer held") ? " earlier code expired;" : ""
          }`
        : "";
      const text = isSynthesis
        ? `Synthesis by ${id} for "${title}": counselors weighed in. Bottom line: proceed carefully.${seen}`
        : `${id} (${stance}) on "${title}": my advice is to ${stance === "cautious" ? "add tests first" : "ship it"}.${cites}${seen}`;
      return { text, model: `mock/${id}`, usage: { inputTokens: user.length, outputTokens: text.length } };
    },
  });
  const broken: Counselor = {
    id: "mock-broken",
    adapter: "mock",
    model: "mock/mock-broken",
    async respond() {
      throw new Error("mock counselor failure");
    },
  };
  return [make("mock-a", "cautious"), make("mock-b", "bold"), broken];
}

/** Mock counselors that are only used when asked for by id. */
export const HIDDEN_MOCKS = new Set(["mock-broken"]);

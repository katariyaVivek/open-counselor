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
      const hearing = mockHearing(id, messages[0]?.content ?? "", user);
      if (hearing) return { text: hearing, model: `mock/${id}`, usage: { inputTokens: user.length, outputTokens: hearing.length } };
      const isSynthesis = messages.some((m) => m.content.includes("moderator of an Open Counselor council"));
      const title = /# Case: (.*)/.exec(user)?.[1] ?? "untitled";
      const files = [...user.matchAll(/<file path="([^"]+)" lines="(\d+)-/g)].map((m) => `${m[1]}:${m[2]}`);
      const cites = files.length ? ` I read ${files.length} shared file(s), see ${files[0]}.` : "";
      const images = messages.flatMap((m) => m.images ?? []);
      const looked = images.length ? ` I saw ${images.length} image(s): ${images.map((i) => i.name).join(", ")}.` : "";
      const blind = user.includes("couldn't be shown to you") ? " I couldn't see the images." : "";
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
        ? `Synthesis by ${id} for "${title}": counselors weighed in. Bottom line: proceed carefully.${looked}${seen}`
        : `${id} (${stance}) on "${title}": my advice is to ${stance === "cautious" ? "add tests first" : "ship it"}.${cites}${looked}${blind}${seen}`;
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
  // A text-only model: refuses requests with images, like a provider would.
  const textOnly = make("mock-blind", "cautious");
  const blindModel: Counselor = {
    ...textOnly,
    async respond(messages, signal) {
      if (messages.some((m) => m.images?.length)) throw new Error("400: this model does not support image input");
      return textOnly.respond(messages, signal);
    },
  };
  return [make("mock-a", "cautious"), make("mock-b", "bold"), broken, blindModel];
}

/**
 * Oversight hearings: members ask questions, then write findings and vote; the
 * chair consolidates. A witness can steer the votes in tests by writing
 * "mock-vote: <level>" (all members) or "mock-vote-<id>: <level>" in testimony.
 */
function mockHearing(id: string, system: string, user: string): string | null {
  const inquiry = mockInquiry(id, system, user);
  if (inquiry) return inquiry;
  const chair = system.includes("You chair an oversight committee");
  if (!chair && !system.includes("member of an oversight committee")) return null;
  const final = /the final round/.test(system) || (chair && system.includes("Write the committee report"));
  const round = /This is round (\d+)/.exec(system)?.[1] ?? "?";
  const answered = [...user.matchAll(/### (Q\d+) \[(\w+)\]/g)].map((m) => `${m[1]} ${m[2]}`);
  const saw = (answered.length ? ` Saw ${answered.join(", ")}.` : "") + (/<repository>/.test(user) ? " Read the repository." : "");
  const json = (v: unknown) => `\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
  if (chair && !final) {
    return `Chair ${id}, round ${round}: the committee wants evidence.${saw}` +
      json({ questions: [{ ask: "Show the test output for the whole project", demand: "npm test output", from: ["mock-a", "mock-b"] }, { ask: "Why is there no rate limit on the API?", from: ["mock-b"] }] });
  }
  if (chair) {
    return `Committee report (chair ${id}).${saw} Summary: tests were not shown.` +
      json({ findings: [{ severity: "major", title: "Test results not produced", finding: "The witness claimed tests pass but produced no output.", evidence: "unverified", recommendation: "Run the suite and attach the output." }, { severity: "minor", title: "No rate limit", finding: "The API has no rate limit.", evidence: "witness's own answer to Q2", recommendation: "Add one." }] });
  }
  if (!final) {
    return `${id}, round ${round}: concerns noted.${saw}` +
      json({ questions: [{ ask: "Show the test output for the whole project", demand: "npm test output" }, { ask: `${id}: what breaks first under load?` }] });
  }
  const vote = new RegExp(`mock-vote-${id}: (\\w+)`).exec(user)?.[1] ?? /mock-vote: (\w+)/.exec(user)?.[1] ?? "none";
  return `${id}, final round ${round}.${saw}` +
    json({ findings: [{ severity: "major", title: `${id}: tests not shown`, finding: "No test output.", evidence: "unverified", recommendation: "Attach it." }] }) +
    `\nSanction vote: ${vote}`;
}

/**
 * Inquiries: members ask for files in the survey round and propose questions
 * citing the code in the review round; the chair merges them.
 */
function mockInquiry(id: string, system: string, user: string): string | null {
  const json = (v: unknown) => `\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
  const exhibits = [...user.matchAll(/<file path="([^"]+)"/g)].map((m) => m[1]);
  const seen = ` Files shown: ${[...new Set(exhibits)].join(", ") || "none"}.`;
  if (system.includes("This is the survey round")) {
    return `${id} survey: the retry worker looks unbounded.${seen}` + json({ files: ["src/retry.ts", "src/not-there.ts", "README.md"] });
  }
  if (system.includes("This is the review round")) {
    return `${id} review.${seen}` +
      json({
        scope: "The retry worker and how the API key is handled.",
        questions: [
          { ask: "Why does the retry loop in src/retry.ts have no upper bound?", cite: "src/retry.ts:3", demand: "a test showing it stops" },
          { ask: `${id}: has the key flagged in src/config.ts:2 been rotated?`, cite: "src/config.ts:2", demand: "the rotation record" },
        ],
      });
  }
  if (system.includes("The members have examined a repository")) {
    return `Chair ${id}: the committee agrees on the retry loop.${seen}` +
      json({
        scope: "The unbounded retry worker in src/retry.ts and whether the committed API key was rotated.",
        questions: [
          { ask: "Why does the retry loop in src/retry.ts have no upper bound?", cite: "src/retry.ts:3", demand: "a test showing it stops", from: ["mock-a", "mock-b", "not-a-member"] },
          { ask: "Has the key flagged in src/config.ts:2 been rotated?", cite: "src/config.ts:2", demand: "the rotation record", from: ["mock-b"] },
        ],
      });
  }
  return null;
}

/** Mock counselors that are only used when asked for by id. */
export const HIDDEN_MOCKS = new Set(["mock-broken", "mock-blind"]);

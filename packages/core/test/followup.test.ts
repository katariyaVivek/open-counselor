import { describe, expect, it } from "vitest";
import { checkFollowUp, followUpMessages, followUpSynthesisMessages } from "../src/followup.js";

const brief = { kind: "bug" as const, title: "Panel 500", problem: "Pages fail after deploy.", question: "Why?" };
const prior = { synthesis: "Consensus: stale socket. Evidence to fetch: stack trace.", opinions: [] };
const f2 = { round: 2, evidence: "TypeError: Cannot read properties of undefined (reading 'some')\n    at availability (registry.ts:69)", notes: "Stack trace from wrangler tail." };

describe("follow-up rounds", () => {
  it("requires something new", () => {
    expect(checkFollowUp({ round: 2 })).toHaveLength(1);
    expect(checkFollowUp({ round: 2, notes: "short" })).toHaveLength(1);
    expect(checkFollowUp(f2)).toEqual([]);
    expect(checkFollowUp({ round: 2, pack: { excerpts: [{ path: "a.ts", startLine: 1, content: "x" }] } })).toEqual([]);
  });

  it("shows the counselor the last synthesis, its own answer and the new evidence", () => {
    const [system, user] = followUpMessages(brief, "advise", prior, [f2], "I think it's a stale socket.");
    expect(system.content).toContain("This is round 2");
    expect(system.content).toContain("what the new evidence settles");
    expect(user.content).toContain("# The council's last synthesis");
    expect(user.content).toContain("Evidence to fetch: stack trace.");
    expect(user.content).toContain("## Round 2: what the seeker brought back");
    expect(user.content).toContain("at availability (registry.ts:69)");
    expect(user.content).toContain("<your-last-answer>\nI think it's a stale socket.");
  });

  it("falls back to the last answers when there was no synthesis, and notes a lost pack", () => {
    const [, user] = followUpMessages(brief, "advise", { synthesis: null, opinions: [{ counselorId: "a", text: "Only answer" }] }, [f2], null, true);
    expect(user.content).toContain('<opinion counselor="a">\nOnly answer');
    expect(user.content).toContain("no longer held");
    expect(user.content).not.toContain("your-last-answer");
  });

  it("asks the moderator what the evidence settled", () => {
    const f3 = { round: 3, evidence: "Attachment: {\"runner\":\"oracle-vm\",\"counselors\":[\"codex\"]}", question: "Is closing old sockets enough?" };
    const [system, user] = followUpSynthesisMessages(brief, "advise", prior, [f2, f3], [{ counselorId: "a", text: "Settled." }]);
    expect(system.content).toContain("round 3");
    expect(system.content).toContain("**What the evidence settled**");
    expect(user.content).toContain("## Round 2: what the seeker brought back");
    expect(user.content).toContain("### Question for this round\nIs closing old sockets enough?");
    expect(user.content.match(/Question for this round/g)).toHaveLength(1);
  });
});

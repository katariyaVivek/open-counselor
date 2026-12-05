import { describe, expect, it } from "vitest";
import { formatCase, opinionMessages, stripReasoning, synthesisMessages } from "../src/prompts.js";

const brief = { title: "Cache choice", problem: "Reads are slow", question: "Redis or in-process LRU?" };

describe("prompts", () => {
  it("formats only the sections that are present", () => {
    const text = formatCase(brief);
    expect(text).toContain("# Case: Cache choice");
    expect(text).toContain("## Question\nRedis or in-process LRU?");
    expect(text).not.toContain("## Context");
  });

  it("puts mode instructions in the system message", () => {
    const [system, user] = opinionMessages(brief, "hammer");
    expect(system.role).toBe("system");
    expect(system.content).toContain("Mode: HAMMER");
    expect(user.content).toContain("Reads are slow");
  });

  it("wraps opinions with counselor ids for synthesis", () => {
    const [, user] = synthesisMessages(brief, "advise", [
      { counselorId: "a", text: "Use Redis" },
      { counselorId: "b", text: "Use LRU" },
    ]);
    expect(user.content).toContain('<opinion counselor="a">\nUse Redis');
    expect(user.content).toContain('<opinion counselor="b">\nUse LRU');
  });

  it("strips think blocks", () => {
    expect(stripReasoning("<think>hmm</think>\nAnswer")).toBe("Answer");
  });
});

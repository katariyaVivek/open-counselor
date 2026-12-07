import { describe, expect, it } from "vitest";
import { CASE_KINDS } from "../src/types.js";
import { CASE_TEMPLATES, caseIssues, checkCase } from "../src/case-check.js";
import { formatCase } from "../src/prompts.js";

const problem = "The nightly export job started timing out after we moved the database to a new region last week.";

describe("case quality gate", () => {
  it("sends back thin cases with what is missing", () => {
    const issues = checkCase({ title: "Export broken", problem: "It times out", question: "why?" }, "bug");
    expect(issues.join("\n")).toMatch(/problem is too short/);
    expect(issues.join("\n")).toMatch(/question is too vague/);
    expect(issues.join("\n")).toMatch(/attempts is required/);
    expect(issues.join("\n")).toMatch(/evidence is required/);
  });

  it("requires what each kind needs", () => {
    const base = { title: "t", problem, question: "What should we change first?" };
    expect(checkCase(base, "decision")).toEqual([expect.stringMatching(/constraints is required/)]);
    expect(checkCase({ ...base, constraints: "Free tier only, no new services" }, "decision")).toEqual([]);
    expect(checkCase({ ...base, context: "short" }, "review")).toEqual([expect.stringMatching(/context is required for a review/)]);
    expect(
      checkCase({ ...base, attempts: "Raised the timeout to 10 minutes; still fails.", evidence: "Error: statement timeout after 600000ms at export.ts:41" }, "bug"),
    ).toEqual([]);
  });

  it("shows the kind and the verbatim evidence to counselors", () => {
    const text = formatCase({ kind: "bug", title: "t", problem, question: "q", evidence: "Error: boom" });
    expect(text).toContain("Kind: a bug");
    expect(text).toContain("## Evidence (verbatim, from the seeker's environment)\nError: boom");
  });

  it("names the field behind each issue", () => {
    const issues = caseIssues({ title: "t", problem, question: "Which one?" }, "decision");
    expect(issues).toEqual([{ field: "question", message: expect.stringMatching(/too vague/) }, { field: "constraints", message: expect.any(String) }]);
  });

  it("has a template for every kind with only placeholders", () => {
    for (const kind of CASE_KINDS) {
      const t = CASE_TEMPLATES[kind];
      expect(t.kind).toBe(kind);
      for (const [k, v] of Object.entries(t)) if (k !== "kind") expect(v).toMatch(/^<.*>$/);
    }
  });
});

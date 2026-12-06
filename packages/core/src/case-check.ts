import type { CaseBrief, CaseKind } from "./types.js";

/**
 * The minimum bar for a case. Counselors can only be as good as the case, so a
 * thin case is sent back to the seeker (with what's missing) before any
 * counselor is called.
 */

export const MIN_PROBLEM_CHARS = 80;
export const MIN_QUESTION_CHARS = 15;
const MIN_FIELD_CHARS = 20;
export const MIN_REVIEW_CONTEXT_CHARS = 200;

const len = (s: string | undefined) => (s ?? "").trim().length;

/** What a case of this kind must include, for tool descriptions. */
export const CASE_REQUIREMENTS: Record<CaseKind, string> = {
  bug: "attempts (what you tried and what happened) and evidence (the exact error, failing test output or logs, pasted verbatim)",
  decision: "constraints (the hard limits any answer must respect); list the options you're weighing in problem or context",
  review: `the actual code, design or plan under review: a pack (excerpts or diff), or context of at least ${MIN_REVIEW_CONTEXT_CHARS} characters`,
};

/** Returns the problems with a case; empty means it can go to the council. */
export function checkCase(brief: CaseBrief, kind: CaseKind): string[] {
  const issues: string[] = [];
  if (len(brief.problem) < MIN_PROBLEM_CHARS) {
    issues.push(`problem is too short (${len(brief.problem)} characters, at least ${MIN_PROBLEM_CHARS}): describe the situation, what you expected and what is at stake.`);
  }
  if (len(brief.question) < MIN_QUESTION_CHARS) {
    issues.push(`question is too vague: ask the specific thing you want answered.`);
  }
  if (kind === "bug") {
    if (len(brief.attempts) < MIN_FIELD_CHARS) issues.push("attempts is required for a bug: what you already tried and what happened each time.");
    if (len(brief.evidence) < MIN_FIELD_CHARS) {
      issues.push("evidence is required for a bug: paste the exact error message, failing test output or logs. Don't paraphrase.");
    }
  }
  if (kind === "decision" && len(brief.constraints) < 10) {
    issues.push("constraints is required for a decision: the hard limits any answer must respect (budget, stack, deadlines, what can't change).");
  }
  const packed = !!brief.pack && (brief.pack.excerpts.length > 0 || len(brief.pack.diff) > 0);
  if (kind === "review" && !packed && len(brief.context) < MIN_REVIEW_CONTEXT_CHARS) {
    issues.push(`context is required for a review: include the actual code (as pack excerpts or a diff) or the design or plan in context (at least ${MIN_REVIEW_CONTEXT_CHARS} characters), not a description of it.`);
  }
  return issues;
}

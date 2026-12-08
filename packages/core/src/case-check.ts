import { packHasContent } from "./pack.js";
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
  review: `the actual code, design or plan under review: a pack (excerpts, a diff, or images of a design), or context of at least ${MIN_REVIEW_CONTEXT_CHARS} characters`,
};

/** One reason a case was sent back, with the field to fix. */
export interface CaseIssue {
  field: "problem" | "question" | "attempts" | "evidence" | "constraints" | "context" | "pack";
  message: string;
}

/** Returns the problems with a case, each with its field; empty means it can go to the council. */
export function caseIssues(brief: CaseBrief, kind: CaseKind): CaseIssue[] {
  const issues: CaseIssue[] = [];
  const add = (field: CaseIssue["field"], message: string) => issues.push({ field, message });
  if (len(brief.problem) < MIN_PROBLEM_CHARS) {
    add("problem", `problem is too short (${len(brief.problem)} characters, at least ${MIN_PROBLEM_CHARS}): describe the situation, what you expected and what is at stake.`);
  }
  if (len(brief.question) < MIN_QUESTION_CHARS) {
    add("question", "question is too vague: ask the specific thing you want answered.");
  }
  if (kind === "bug") {
    if (len(brief.attempts) < MIN_FIELD_CHARS) add("attempts", "attempts is required for a bug: what you already tried and what happened each time.");
    if (len(brief.evidence) < MIN_FIELD_CHARS) {
      add("evidence", "evidence is required for a bug: paste the exact error message, failing test output or logs. Don't paraphrase.");
    }
  }
  if (kind === "decision" && len(brief.constraints) < 10) {
    add("constraints", "constraints is required for a decision: the hard limits any answer must respect (budget, stack, deadlines, what can't change).");
  }
  const packed = packHasContent(brief.pack);
  if (kind === "review" && !packed && len(brief.context) < MIN_REVIEW_CONTEXT_CHARS) {
    add("context", `context is required for a review: include the actual code (as pack excerpts or a diff), images of the design (pack media), or the design or plan in context (at least ${MIN_REVIEW_CONTEXT_CHARS} characters), not a description of it.`);
  }
  return issues;
}

/** Returns the problems with a case as messages; empty means it can go to the council. */
export function checkCase(brief: CaseBrief, kind: CaseKind): string[] {
  return caseIssues(brief, kind).map((i) => i.message);
}

/**
 * A fill-in skeleton per kind, returned when a case is sent back. Placeholders
 * only: the seeker supplies the facts, the hub never invents them.
 */
export const CASE_TEMPLATES: Record<CaseKind, Record<string, string>> = {
  bug: {
    kind: "bug",
    title: "<one line: what is broken>",
    problem: "<what you were doing, what you expected, what happened instead, and what is at stake>",
    attempts: "<each thing you tried and what happened>",
    evidence: "<the exact error, failing test output or log lines, pasted verbatim>",
    question: "<the one thing you want answered, e.g. what is the most likely cause and how do I confirm it?>",
  },
  decision: {
    kind: "decision",
    title: "<one line: the choice>",
    problem: "<the situation, the options you are weighing (A, B, ...) and their trade-offs>",
    constraints: "<hard limits any answer must respect: budget, stack, deadlines, what can't change>",
    question: "<the choice you want made, e.g. A or B, and what would change the answer?>",
  },
  review: {
    kind: "review",
    title: "<one line: what is under review>",
    problem: "<what the code, design or plan is for and what worries you about it>",
    context: "<the plan or design itself (200+ characters), or share code in pack>",
    question: "<what you want judged, e.g. what is the riskiest part and what would you change first?>",
  },
};

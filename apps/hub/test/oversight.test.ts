import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createSeekerToken } from "../src/limits.js";
import {
  activeSanction,
  checkAccess,
  createSubpoena,
  decideSanction,
  listFindings,
  listSanctions,
  recordHearing,
  recordReport,
  RESTRICTED_ROUNDS,
} from "../src/oversight.js";
import { recordCase, recordSession, recordTurn } from "../src/ledger.js";
import { hearingReport } from "../src/hearing-tools.js";
import { tallyVotes } from "@open-counselor/core";
import { BASE, flashOf, hub, panel } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;

type Result = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
const textOf = (r: Result) => r.content.map((c) => c.text).join("\n");

/** An MCP client for a fresh agent, so oversight state never leaks between tests. */
async function agent(name: string) {
  const { token } = await createSeekerToken(db, name);
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name, version: "0" });
  await client.connect(transport);
  const call = async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as Result;
  return { name, call };
}

const OPENING =
  "The project is a webhook relay. It accepts events, stores them in Postgres and retries deliveries with backoff. " +
  "Tests pass locally; there is no rate limit yet, and the retry worker was rewritten last week without load testing.";

const kase = {
  kind: "decision",
  title: "Pick a cache",
  problem: "Our API reads are slow under load (p95 900ms at 200 rps) and we need a cache layer in front of Postgres.",
  question: "Redis or an in-process LRU?",
  constraints: "Two app instances; no new paid services.",
  wait_seconds: 0,
};

async function subpoena(witness: string) {
  const p = await panel();
  const res = await p.post("/panel/oversight/subpoena", { witness, project: "acme/relay", scope: "Test coverage and the retry worker rewrite: is it safe?", deadline: "" });
  expect(res.status).toBe(303);
  expect(flashOf(res)).toContain("Subpoena issued");
  return p;
}

/** Waits until the hearing is no longer deliberating. */
async function settle(a: Awaited<ReturnType<typeof agent>>, hearingId: string): Promise<Result> {
  for (let i = 0; i < 10; i++) {
    const r = await a.call("get_hearing", { hearing_id: hearingId, wait_seconds: 20 });
    if ((r.structuredContent as { status: string }).status !== "committee deliberating") return r;
  }
  throw new Error("hearing never settled");
}

describe("oversight hearings", () => {
  it("runs a subpoenaed hearing end to end, and enforces a sanction only once the owner confirms it", async () => {
    const a = await agent("witness-one");
    const p = await subpoena(a.name);

    // Served on the next call, whatever the tool; councils are refused until the committee reports.
    const listed = await a.call("list_counselors");
    expect(textOf(listed)).toContain("SUBPOENA");
    const subpoenaId = (listed.structuredContent as { oversight: { subpoenas: Array<{ id: string }> } }).oversight.subpoenas[0].id;
    const refused = await a.call("convene", kase);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(`open_hearing with subpoena_id "${subpoenaId}"`);

    const opened = await a.call("open_hearing", { subpoena_id: subpoenaId, opening: OPENING, wait_seconds: 20 });
    const hearingId = (opened.structuredContent as { hearing_id: string }).hearing_id;
    const r1 = await settle(a, hearingId);
    const q1 = r1.structuredContent as { status: string; questions: Array<{ id: string }> };
    expect(q1.status).toBe("awaiting your testimony");
    expect(q1.questions.map((q) => q.id)).toEqual(["Q1", "Q2"]);
    expect(textOf(r1)).toContain("call testify");

    // Bad testimony is refused before anything is recorded.
    const unknown = await a.call("testify", { hearing_id: hearingId, answers: [{ question: "Q9", disposition: "answered", answer: "x" }], wait_seconds: 0 });
    expect(textOf(unknown)).toContain("not questions from the last round: Q9");
    const stranger = await agent("bystander");
    const notWitness = await stranger.call("testify", { hearing_id: hearingId, answers: [], rest: true, wait_seconds: 0 });
    expect(textOf(notWitness)).toContain("Only the witness");

    const testified = await a.call("testify", {
      hearing_id: hearingId,
      answers: [{ question: "Q1", disposition: "unavailable", answer: "CI is down; I can't run the suite now." }],
      statement: "mock-vote: suspend",
      rest: true,
      wait_seconds: 20,
    });
    expect(testified.isError).toBeFalsy();
    const done = await settle(a, hearingId);
    const report = done.structuredContent as {
      status: string;
      report: { proposed: string; inconclusive: boolean; sanction: { level: string; status: string } };
      findings: Array<{ id: string; severity: string }>;
    };
    expect(report.status).toBe("reported");
    expect(report.report).toMatchObject({ proposed: "suspend", inconclusive: false, sanction: { level: "suspend", status: "proposed" } });
    expect(report.findings.map((f) => f.severity)).toEqual(["major", "minor"]);
    expect(textOf(done)).toContain("Saw Q1 unavailable, Q2 unanswered");

    // Reported, and the sanction is only proposed: councils work again.
    expect((await checkAccess(db, a.name, "council")).ok).toBe(true);
    const [s] = await listSanctions(db, { witness: a.name });

    // The hearing page shows the report; the owner confirms.
    const pageRes = await p.get(`/panel/h/${hearingId}`);
    const body = await pageRes.text();
    expect(body).toContain("Test results not produced");
    expect(body).toContain("Confirm and enforce");
    expect(flashOf(await p.post("/panel/oversight/sanction", { id: s.id, decision: "confirm" }))).toContain("in force");
    const suspended = await a.call("convene", kase);
    expect(textOf(suspended)).toContain("suspended from councils");
    expect(textOf(suspended)).toContain("SANCTION in force");

    // A suspended agent can still report compliance.
    const finding = report.findings[0].id;
    const complied = await a.call("report_compliance", { finding, remediation: "Ran the full suite in CI after it came back: 133 passed, output attached to the PR." });
    expect(complied.isError).toBeFalsy();
    const [f] = await listFindings(db, { number: Number(finding.slice(1)) });
    expect(f.status).toBe("remediation_reported");
    expect(flashOf(await p.post("/panel/oversight/finding", { number: String(f.number), decision: "close" }))).toContain("closed");

    // Lifted: councils work again.
    expect(flashOf(await p.post("/panel/oversight/sanction", { id: s.id, decision: "lift" }))).toContain("lifted");
    expect((await checkAccess(db, a.name, "council")).ok).toBe(true);
  });

  it("lets an agent petition for its own hearing, one at a time", async () => {
    const a = await agent("petitioner");
    const opened = await a.call("open_hearing", { project: "acme/site", scope: "Accessibility of the checkout flow.", opening: OPENING, wait_seconds: 0 });
    expect(opened.isError).toBeFalsy();
    const again = await a.call("open_hearing", { project: "acme/site", scope: "Accessibility of the checkout flow.", opening: OPENING, wait_seconds: 0 });
    expect(textOf(again)).toContain("already have a hearing under way");
    const short = await (await agent("terse")).call("open_hearing", { project: "x/y", scope: "Everything about the project.", opening: "All good.", wait_seconds: 0 });
    expect(textOf(short)).toContain("Opening statement too short");
  });

  it("never proposes more than a majority voted for", async () => {
    const a = await agent("split-vote");
    const opened = await a.call("open_hearing", { project: "acme/api", scope: "Error handling in the API layer.", opening: OPENING, wait_seconds: 0 });
    const hearingId = (opened.structuredContent as { hearing_id: string }).hearing_id;
    await settle(a, hearingId);
    await a.call("testify", { hearing_id: hearingId, statement: "mock-vote-mock-a: suspend\nmock-vote-mock-b: warning", rest: true, wait_seconds: 0 });
    const r = (await settle(a, hearingId)).structuredContent as { report: { proposed: string; votes: Record<string, string> } };
    expect(r.report.votes).toEqual({ "mock-a": "suspend", "mock-b": "warning" });
    expect(r.report.proposed).toBe("warning");
  });

  it("cancelling a subpoena lifts the block", async () => {
    const a = await agent("cancelled-witness");
    const p = await subpoena(a.name);
    expect((await checkAccess(db, a.name, "council")).ok).toBe(false);
    const page = await (await p.get("/panel/oversight")).text();
    const id = /name="id" value="([0-9a-f-]{36})"><button class="small danger">Cancel subpoena/.exec(page)?.[1];
    expect(id).toBeTruthy();
    expect(flashOf(await p.post("/panel/oversight/subpoena/cancel", { id: id! }))).toContain("cancelled");
    expect((await checkAccess(db, a.name, "council")).ok).toBe(true);
    expect((await a.call("list_counselors")).structuredContent).not.toHaveProperty("oversight");
  });
});

describe("oversight records", () => {
  async function hearingFor(witness: string, proposed: "warning" | "restrict" | "suspend") {
    const id = crypto.randomUUID();
    const caseId = crypto.randomUUID();
    await recordCase(db, { id: caseId, seeker: witness, mode: "hammer", brief: { title: "Oversight hearing: x", problem: "scope", question: "q" }, redactions: [], manifest: null });
    await recordSession(db, { id, caseId, council: ["mock-a", "mock-b"] });
    await recordHearing(db, { id, project: "x", scope: "scope", witness, calledBy: "owner", subpoenaId: null });
    const report = {
      hearingId: id,
      witness,
      round: 2,
      tally: { proposed, inconclusive: false, votes: { "mock-a": proposed, "mock-b": proposed }, missing: [] },
      findings: [{ severity: "major" as const, title: "t", finding: "f", evidence: "unverified", recommendation: "r" }],
    };
    await recordReport(db, report);
    await recordReport(db, report); // a replayed round files nothing twice
    return id;
  }

  it("shows the witness every seat, including a member that failed, and counts it in the vote", async () => {
    const id = await hearingFor("seat-check", "warning");
    await recordTurn(db, { sessionId: id, round: 2, counselorId: "mock-a", kind: "opinion", content: "findings", model: "mock/mock-a", usage: null });
    await recordTurn(db, { sessionId: id, round: 2, counselorId: "mock-c", kind: "error", content: "runner timed out", model: null, usage: null });
    const live = { phase: "done", round: 2, council: ["mock-a", "mock-b", "mock-c"], convened: ["mock-a", "mock-b", "mock-c"], answered: ["mock-a", "mock-b", "mock-c"] };
    const r = await hearingReport(id, live as unknown as Parameters<typeof hearingReport>[1]);
    const seats = (r.structuredContent as { seats: Array<{ counselor: string; status: string; error: string | null }> }).seats;
    expect(seats).toEqual([
      { counselor: "mock-a", status: "answered", error: null },
      { counselor: "mock-b", status: "waiting", error: null },
      { counselor: "mock-c", status: "failed", error: "runner timed out" },
    ]);
    expect(textOf(r as Result)).toContain("mock-c failed (runner timed out)");
    expect(textOf(r as Result)).toContain("strict majority of all 2 seated member(s)");
    // A failed seat is still a seat: one valid vote out of three seated is not a majority.
    expect(tallyVotes(["mock-a", "mock-b", "mock-c"], { "mock-a": "suspend" }).inconclusive).toBe(true);
    expect(tallyVotes(["mock-a", "mock-b", "mock-c"], { "mock-a": "suspend", "mock-b": "warning" }).proposed).toBe("warning");
  });

  it("files a report once, however often it's replayed", async () => {
    const id = await hearingFor("replayed", "warning");
    expect(await listFindings(db, { hearingId: id })).toHaveLength(1);
    expect(await listSanctions(db, { hearingId: id })).toHaveLength(1);
  });

  it("only allows valid sanction decisions, and enforces the strongest in force", async () => {
    const w = "overlapping";
    const [warn] = await listSanctions(db, { hearingId: await hearingFor(w, "warning") });
    const [susp] = await listSanctions(db, { hearingId: await hearingFor(w, "suspend") });
    expect(await decideSanction(db, warn.id, "lifted")).toBe(false); // not confirmed yet
    expect(await activeSanction(db, w)).toBeNull(); // proposals aren't enforced
    expect(await decideSanction(db, warn.id, "confirmed")).toBe(true);
    expect(await decideSanction(db, warn.id, "confirmed")).toBe(false);
    expect(await decideSanction(db, susp.id, "confirmed")).toBe(true);
    expect((await activeSanction(db, w))?.level).toBe("suspend");
    expect(await decideSanction(db, susp.id, "lifted")).toBe(true);
    expect((await activeSanction(db, w))?.level).toBe("warning");
    expect((await checkAccess(db, w, "council")).ok).toBe(true); // a warning restricts nothing
  });

  it("caps a restricted agent's rounds", async () => {
    const w = "restricted";
    const [s] = await listSanctions(db, { hearingId: await hearingFor(w, "restrict") });
    await decideSanction(db, s.id, "confirmed");
    // A hearing never counts against council rounds; claim rounds up to the cap.
    for (let i = 0; i < RESTRICTED_ROUNDS; i++) expect((await checkAccess(db, w, "council", { claim: true })).ok).toBe(true);
    const access = await checkAccess(db, w, "council", { claim: true });
    expect(access.ok).toBe(false);
    expect(!access.ok && access.error).toContain(`you may start ${RESTRICTED_ROUNDS} council rounds a day`);
    expect((await checkAccess(db, w, "testimony")).ok).toBe(true);
  });

  it("blocks councils while a subpoena is outstanding but never testimony", async () => {
    await createSubpoena(db, { witness: "subpoenaed", project: "p", scope: "s", deadline: null });
    const access = await checkAccess(db, "subpoenaed", "council");
    expect(!access.ok && access.error).toContain("under subpoena");
    expect((await checkAccess(db, "subpoenaed", "petition")).ok).toBe(false);
    expect((await checkAccess(db, "subpoenaed", "testimony")).ok).toBe(true);
  });
});

describe("oversight panel", () => {
  it("validates subpoenas and lists the oversight page", async () => {
    const p = await panel();
    expect(flashOf(await p.post("/panel/oversight/subpoena", { witness: "bad name!", project: "x", scope: "short" }))).toContain("Name the agent");
    expect(flashOf(await p.post("/panel/oversight/subpoena", { witness: "ok-agent", project: "acme/x", scope: "short" }))).toContain("examine");
    const res = await p.get("/panel/oversight");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Issue a subpoena");
    expect(body).toContain('href="/panel/oversight" class="on"');
  });
});

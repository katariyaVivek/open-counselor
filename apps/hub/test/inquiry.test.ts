import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { renderFile, type RepoFilesMessage, type RepoSnapshotMessage } from "@open-counselor/core";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getInquiry, type InquiryInfo } from "../src/inquiries.js";
import { createSeekerToken } from "../src/limits.js";
import { getSubpoena, listQuestions, listTestimony } from "../src/oversight.js";
import { listTurns } from "../src/ledger.js";
import { TEST_RUNNER_TOKEN } from "./constants.js";
import { BASE, connectRunner, flashOf, hub, panel, sleep, type FakeRunner } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;
const SHA = "1234567890abcdef1234567890abcdef12345678";

type Result = { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
const textOf = (r: Result) => r.content.map((c) => c.text).join("\n");

async function agent(name: string) {
  const { token } = await createSeekerToken(db, name);
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name, version: "0" });
  await client.connect(transport);
  return { name, call: async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as Result };
}

const FILES: Record<string, string> = {
  "README.md": "# Relay\nA webhook relay.\n",
  "src/retry.ts": "export async function retry(fn: () => Promise<void>) {\n  let n = 0;\n  while (true) {\n    try { return await fn(); } catch { n++; }\n  }\n}\n",
  "src/config.ts": "export const region = 'eu';\n[REDACTED line: openai-key]\n",
};

/** A runner that serves a pretend repository, already scanned, the way the real one answers. */
function repoRunner(jobs: Array<RepoSnapshotMessage | RepoFilesMessage>) {
  return (m: RepoSnapshotMessage | RepoFilesMessage, r: FakeRunner) => {
    jobs.push(m);
    if (m.type === "repo_snapshot") {
      if (m.repo === "acme/gone") return r.send({ type: "repo_result", jobId: m.jobId, ok: false, error: "github.com/acme/gone isn't a public repository, or it doesn't exist" });
      const digest = `Repository: github.com/${m.repo} at commit ${SHA}\n\n${renderFile("README.md", FILES["README.md"])}`;
      r.send({
        type: "repo_result",
        jobId: m.jobId,
        ok: true,
        snapshot: {
          summary: {
            repo: m.repo, ref: m.ref ?? null, sha: SHA, redactor: "1", fetchedAt: new Date().toISOString(),
            coverage: { text: 3, withheld: 1 }, entries: 4, truncated: false,
            redactions: { total: 1, high: 1, possible: 0, lines: [{ path: "src/config.ts", line: 2, kinds: ["openai-key"] }] },
            withheld: [{ path: ".env", reason: "credential file", keys: ["OPENAI_API_KEY"] }],
            digest: { chars: digest.length, sha256: "runner-says", files: 1 },
          },
          digest,
          paths: Object.keys(FILES),
          shown: ["README.md"],
        },
      });
    } else {
      r.send({ type: "repo_result", jobId: m.jobId, ok: true, files: m.paths.map((p) => (FILES[p] ? { path: p, text: FILES[p] } : { path: p, withheld: "not in the snapshot" })) });
    }
  };
}

async function settled(id: string): Promise<InquiryInfo> {
  for (let i = 0; i < 100; i++) {
    const inq = await getInquiry(db, id);
    if (inq && inq.status !== "running") return inq;
    await sleep(200);
  }
  throw new Error("inquiry never settled");
}

describe("inquiries", () => {
  it("drafts a subpoena from a repository, serves it, and hears the witness on the same commit", async () => {
    const none = await (await panel()).post("/panel/oversight/subpoena", { witness: "inquiry-witness", project: "", repo: "acme/relay", scope: "" });
    expect(flashOf(none)).toContain("No runner that can read repositories");

    const jobs: Array<RepoSnapshotMessage | RepoFilesMessage> = [];
    const runner = await connectRunner(TEST_RUNNER_TOKEN, { features: ["repo"], onRepo: repoRunner(jobs) });
    await runner.welcome;
    const p = await panel();
    const a = await agent("inquiry-witness");

    const res = await p.post("/panel/oversight/subpoena", { witness: "drafted-for", project: "", repo: "https://github.com/acme/relay/tree/main", scope: "The retry worker worries me.", deadline: "" });
    expect(flashOf(res)).toContain("The committee is examining github.com/acme/relay");
    const id = /#inquiry-([0-9a-f-]{36})/.exec(res.headers.get("location") ?? "")?.[1];
    expect(id).toBeTruthy();

    // Nothing reaches the agent while the committee drafts.
    expect(textOf(await a.call("list_counselors"))).not.toContain("SUBPOENA");

    const inq = await settled(id!);
    expect(inq.status).toBe("drafted");
    expect(inq.project).toBe("acme/relay");
    expect(inq.snapshot?.sha).toBe(SHA);
    // The hub hashes the digest itself.
    expect(inq.snapshot?.digest?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(jobs[0]).toMatchObject({ type: "repo_snapshot", repo: "acme/relay", ref: "main", focus: "The retry worker worries me." });
    // Only files in the snapshot, not already shown, are fetched, at the pinned commit.
    expect(jobs[1]).toMatchObject({ type: "repo_files", sha: SHA, paths: ["src/retry.ts"] });

    const turns = await listTurns(db, id!);
    expect(turns.find((t) => t.round === 2 && t.kind === "opinion")?.content).toContain("Files shown: README.md, src/retry.ts");
    expect(inq.draft?.questions.map((q) => q.id)).toEqual(["Q1", "Q2"]);
    expect(inq.draft?.questions[0].from).toEqual(["mock-a", "mock-b"]); // unknown members dropped
    expect(inq.draft?.questions[0].cite).toBe("src/retry.ts:3");

    const page = await (await p.get("/panel/oversight")).text();
    const session = await (await p.get(`/panel/s/${id}`)).text();
    expect(session).toContain("An inquiry into github.com/acme/relay");
    expect(session).toContain("files fetched for the committee");
    expect(session).not.toContain("the seeker followed up");
    expect(page).toContain("draft ready");
    expect(page).toContain("src/config.ts:2");
    expect(page).toContain("Rotate any real credential");
    expect(page).toContain("OPENAI_API_KEY");

    // The owner keeps one question and edits the scope; a bad agent name is refused.
    expect(flashOf(await p.post("/panel/oversight/inquiry/serve", { id: id!, witness: "two words", scope: "The unbounded retry worker in src/retry.ts.", keep: "Q2" }))).toContain("Name the agent");
    const served = await p.post("/panel/oversight/inquiry/serve", { id: id!, witness: a.name, scope: "The unbounded retry worker in src/retry.ts.", keep: "Q2", deadline: "" });
    expect(flashOf(served)).toContain(`Subpoena served to ${a.name} with 1 question`);
    expect(flashOf(await p.post("/panel/oversight/inquiry/serve", { id: id!, scope: "The unbounded retry worker again.", keep: "Q1" }))).toContain("served");
    const after = await getInquiry(db, id!);
    expect(after?.status).toBe("served");
    const sub = (await getSubpoena(db, after!.subpoenaId!))!;
    // Served to a different agent than it was drafted for.
    expect(sub).toMatchObject({ witness: a.name, repo: "acme/relay", sha: SHA, scope: "The unbounded retry worker in src/retry.ts.", inquiryId: id });
    expect(sub.questions.map((q) => [q.id, q.cite])).toEqual([["Q1", "src/config.ts:2"]]);

    // The witness sees the questions and must answer them with its opening statement.
    const notice = await a.call("get_hearing");
    expect(textOf(notice)).toContain("SUBPOENA");
    expect(textOf(notice)).toContain("github.com/acme/relay");
    expect(textOf(notice)).toContain("Q1: Has the key flagged in src/config.ts:2 been rotated?");
    const stray = await a.call("open_hearing", { subpoena_id: sub.id, opening: "x".repeat(250), answers: [{ question: "Q7", disposition: "answered", answer: "?" }], wait_seconds: 0 });
    expect(textOf(stray)).toContain("Not questions of this subpoena: Q7");

    const opening =
      "The relay accepts webhooks and retries failed deliveries. The retry worker has no upper bound today, which I know " +
      "is a risk; the key in config was a test key that has since been revoked. Tests cover the happy path only.";
    const opened = await a.call("open_hearing", {
      subpoena_id: sub.id,
      opening,
      answers: [{ question: "Q1", disposition: "answered", answer: "Yes, revoked on Monday.", evidence: "provider dashboard: key revoked" }],
      wait_seconds: 20,
    });
    expect(opened.isError, textOf(opened)).toBeFalsy();
    const hearingId = (opened.structuredContent as { hearing_id: string }).hearing_id;
    let state = opened;
    for (let i = 0; i < 10 && (state.structuredContent as { status: string }).status === "committee deliberating"; i++) {
      state = await a.call("get_hearing", { hearing_id: hearingId, wait_seconds: 20 });
    }
    expect((state.structuredContent as { repository: unknown }).repository).toEqual({ repo: "acme/relay", sha: SHA });
    // Committee questions are numbered after the subpoena's.
    expect((state.structuredContent as { questions: Array<{ id: string }> }).questions.map((q) => q.id)).toEqual(["Q2", "Q3"]);
    const hturns = await listTurns(db, hearingId);
    expect(hturns.find((t) => t.kind === "opinion")?.content).toContain("Read the repository.");
    expect(hturns.find((t) => t.kind === "opinion")?.content).toContain("Saw Q1 answered");
    expect((await listQuestions(db, hearingId)).filter((q) => q.round === 0).map((q) => q.id)).toEqual(["Q1"]);
    expect((await listTestimony(db, hearingId)).map((t) => [t.round, t.question, t.disposition])).toEqual([[1, "Q1", "answered"]]);

    const hpage = await (await p.get(`/panel/h/${hearingId}`)).text();
    expect(hpage).toContain("Answers to the subpoena's questions");
    expect(hpage).toContain("github.com/acme/relay");
    runner.ws.close();
  });

  it("reports a repository the runner can't read, and refuses links that aren't public GitHub", async () => {
    const p = await panel();
    expect(flashOf(await p.post("/panel/oversight/subpoena", { witness: "inq-two", repo: "https://gitlab.com/a/b", scope: "" }))).toContain("public github.com link");

    const runner = await connectRunner(TEST_RUNNER_TOKEN, { features: ["repo"], onRepo: repoRunner([]) });
    await runner.welcome;
    const res = await p.post("/panel/oversight/subpoena", { witness: "inq-two", project: "", repo: "acme/gone", scope: "" });
    const id = /#inquiry-([0-9a-f-]{36})/.exec(res.headers.get("location") ?? "")?.[1]!;
    const inq = await settled(id);
    expect(inq.status).toBe("failed");
    expect(inq.failure).toContain("isn't a public repository");
    expect(flashOf(await p.post("/panel/oversight/inquiry/serve", { id, scope: "Something long enough to serve." }))).toContain("nothing to serve");
    expect(flashOf(await p.post("/panel/oversight/inquiry/discard", { id }))).toContain("discarded");
    expect((await getInquiry(db, id))?.status).toBe("discarded");
    runner.ws.close();
  });
});

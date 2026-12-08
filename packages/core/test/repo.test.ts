import { describe, expect, it } from "vitest";
import {
  buildDigest,
  excerpt,
  renderFile,
  citedPaths,
  draftSubpoena,
  formatRepoEvidence,
  hearingMemberMessages,
  inquiryChairMessages,
  inquiryMemberMessages,
  lineSecretKinds,
  parseRepoUrl,
  requestedFiles,
  scanFile,
  secretInPath,
  type SnapshotEntry,
} from "../src/index.js";

// Fake secrets are assembled at runtime so no real-looking credential sits in the repository.
const rnd = (n: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") => {
  let x = 7;
  let out = "";
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += alphabet[x % alphabet.length];
  }
  return out;
};
const HEX = "0123456789abcdef";
const canary = {
  openai: `sk-${"proj"}-${rnd(48)}`,
  github: `${"gh"}p_${rnd(36)}`,
  aws: `AK${"IA"}${rnd(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`,
  awsSecret: rnd(40),
  pemBody: rnd(64, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"),
  yamlSecret: `zz${rnd(30)}`,
  shortPw: "hunter22",
  composePw: "s3cr3t9",
  hexKey: rnd(64, HEX),
  dockerToken: rnd(24),
  notebookToken: `${"xo"}xb-${rnd(30)}`,
  jsonAws: `AK${"IA"}${rnd(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`,
  pathToken: `${"gh"}p_${rnd(36)}`,
  randomConst: rnd(40),
};

const files: Record<string, string> = {
  "src/client.ts": `import OpenAI from "openai";\nconst accessToken = req.headers.authorization;\nconst options = { token: accessToken };\nexport const client = new OpenAI({ apiKey: "${canary.openai}" });\n`,
  "scripts/deploy.sh": `#!/bin/sh\nexport GH_TOKEN=${canary.github}\necho deploying\n`,
  ".env": `AWS_ACCESS_KEY_ID=${canary.aws}\nAWS_SECRET_ACCESS_KEY=${canary.awsSecret}\n`,
  "src/certs.ts": `export const key = \`-----BEGIN RSA PRIVATE KEY-----\n${canary.pemBody}\n${canary.pemBody}\n-----END RSA PRIVATE KEY-----\`;\nexport const ok = 1;\n`,
  "config/app.yaml": `name: demo\noauth:\n  client_secret: |\n    ${canary.yamlSecret}\n  client_id: public-id\nport: 8080\n`,
  "docs/setup.md": `Log in with password: ${canary.shortPw}\n`,
  "docker-compose.yml": `services:\n  db:\n    environment:\n      DB_PASSWORD=${canary.composePw}\n`,
  "src/signing.py": `SIGNING = "${canary.hexKey}"\n`,
  Dockerfile: `FROM node:22\nENV NPM_AUTH_TOKEN ${canary.dockerToken}\n`,
  "analysis.ipynb": `{"cells": [{"outputs": [{"text": "slack ${canary.notebookToken}"}]}]}`,
  "infra/aws.json": `{"region": "us-east-1", "key": "${canary.jsonAws}"}`,
  "src/consts.ts": `export const INTERNAL = "${canary.randomConst}";\n`,
  ".github/workflows/ci.yml": `jobs:\n  build:\n    steps:\n      - uses: actions/checkout@${"a".repeat(8)}${rnd(32, HEX)}\n`,
  "src/ids.ts": `export const ORG = "123e4567-e89b-12d3-a456-426614174000";\nexport function release_notes_2024_01_15() {}\nconst token: string = "";\n`,
};

describe("repository URLs", () => {
  it("reads owner/name, @ref and github.com URLs, and refuses anything else", () => {
    expect(parseRepoUrl("acme/api")).toEqual({ owner: "acme", name: "api" });
    expect(parseRepoUrl("acme/api@v1.2")).toEqual({ owner: "acme", name: "api", ref: "v1.2" });
    expect(parseRepoUrl("https://github.com/acme/api.git")).toEqual({ owner: "acme", name: "api" });
    expect(parseRepoUrl("https://github.com/acme/api/tree/feature/x")).toEqual({ owner: "acme", name: "api", ref: "feature/x" });
    for (const bad of ["http://github.com/acme/api", "https://gitlab.com/acme/api", "https://user:pw@github.com/acme/api", "https://github.com/acme", "acme/api@../x", "../etc/passwd", "acme/api/blob/main/x"]) {
      expect(parseRepoUrl(bad), bad).toBeNull();
    }
  });
});

describe("the repository scanner", () => {
  it("doesn't take Windows package names for secrets, but still sees a key beside one", () => {
    expect(lineSecretKinds('assert_eq!(package_names("SpotifyAB.SpotifyMusic_1.2.3.0_x64__zpdnekdrzrea0"), None);', true)).toEqual([]);
    expect(lineSecretKinds("/// `Microsoft.WindowsTerminal_1.21_x64__8wekyb3d8bbwe` and Microsoft.WindowsTerminal_8wekyb3d8bbwe", true)).toEqual([]);
    expect(lineSecretKinds(`let k = "${canary.openai}"; // Microsoft.WindowsTerminal_8wekyb3d8bbwe`, true)).toContain("openai-key");
    // Not the publisher alphabet (has i, l, o, u) or not a package name: still flagged.
    expect(lineSecretKinds(`x = "${rnd(8)}9Q4zL7uI0o${rnd(8)}"`, true)).toContain("high-entropy");
  });

  const scanned = Object.fromEntries(Object.entries(files).map(([p, t]) => [p, scanFile(p, t)]));

  it("never lets a planted secret value through", () => {
    for (const [path, r] of Object.entries(scanned)) {
      for (const [name, value] of Object.entries(canary)) {
        expect(r.text ?? "", `${name} in ${path}`).not.toContain(value);
        expect(JSON.stringify(r.keys ?? []), `${name} in ${path} keys`).not.toContain(value);
      }
    }
  });

  it("withholds credential files and data files with a credential, keeping only key names", () => {
    expect(scanned[".env"]).toMatchObject({ withheld: "credential file", keys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] });
    expect(scanned[".env"].text).toBeUndefined();
    expect(scanned["infra/aws.json"].withheld).toBe("data or config file with a credential");
    expect(scanned["analysis.ipynb"].withheld).toContain("notebook");
  });

  it("replaces whole lines, keeping line numbers, and says what it found", () => {
    const client = scanned["src/client.ts"];
    expect(client.hits.map((h) => h.line)).toEqual([4]);
    expect(client.hits[0].kinds).toContain("openai-key");
    expect(client.text!.split("\n")[3]).toMatch(/^\[REDACTED line: [a-z, -]*openai-key[a-z, -]*\]$/);
    expect(client.text).toContain("const options = { token: accessToken };");
    const certs = scanned["src/certs.ts"];
    expect(certs.hits.map((h) => h.line)).toEqual([1, 2, 3, 4]);
    expect(certs.text!.split("\n")[4]).toBe("export const ok = 1;");
    const yaml = scanned["config/app.yaml"];
    expect(yaml.hits.map((h) => h.line)).toContain(4);
    expect(yaml.text).toContain("client_id: public-id");
    expect(scanned["docker-compose.yml"].hits[0].kinds).toContain("assigned-secret");
    expect(scanned["src/signing.py"].hits[0].kinds).toContain("hex-key");
    expect(scanned["src/consts.ts"].hits[0].kinds).toContain("high-entropy");
  });

  it("leaves ordinary code alone: commit pins, UUIDs, names with numbers, type annotations", () => {
    expect(scanned[".github/workflows/ci.yml"].hits).toEqual([]);
    expect(scanned["src/ids.ts"].hits).toEqual([]);
    expect(lineSecretKinds("const accessToken = req.headers.authorization;", true)).toEqual([]);
  });

  it("withholds file names that look like secrets", () => {
    expect(secretInPath(`keys/${canary.pathToken}.txt`)).toBe(true);
    expect(secretInPath("src/api/token-refresh.ts")).toBe(false);
  });

  it("builds a digest that lists what it hid and left out, in priority order, within budget", () => {
    const entries: SnapshotEntry[] = [
      ...Object.entries(scanned).map(([path, r]) => ({
        path,
        bytes: files[path].length,
        status: r.withheld ? ("withheld" as const) : ("text" as const),
        lines: files[path].split("\n").length,
        ...(r.withheld ? { reason: r.withheld, keys: r.keys } : {}),
      })),
      { path: "README.md", bytes: 40, status: "text", lines: 2 },
      { path: "logo.png", bytes: 9000, status: "binary" },
      { path: "vendor/lib", bytes: 0, status: "submodule" },
    ];
    const texts: Record<string, string> = { "README.md": "# Demo\nA payments API.\n" };
    for (const [p, r] of Object.entries(scanned)) if (r.text !== undefined) texts[p] = r.text;
    const lines = Object.entries(scanned).flatMap(([path, r]) => r.hits.map((h) => ({ path, ...h })));
    const { text, files: shown } = buildDigest({
      summary: {
        repo: "acme/api",
        ref: "main",
        sha: "a".repeat(40),
        redactor: "1",
        fetchedAt: "2026-12-08T10:00:00.000Z",
        coverage: { text: 13, withheld: 3, binary: 1, submodule: 1 },
        entries: entries.length,
        truncated: false,
        redactions: { total: lines.length, high: 3, possible: lines.length - 3, lines },
        withheld: entries.filter((e) => e.status === "withheld").map((e) => ({ path: e.path, reason: e.reason!, keys: e.keys })),
      },
      entries,
      read: (p) => texts[p],
      focus: "the signing keys",
      budget: 4_000,
    });
    for (const [name, value] of Object.entries(canary)) expect(text, name).not.toContain(value);
    expect(text).toContain("Secrets the scanner hid:");
    expect(text).toMatch(/- src\/client\.ts:4 \([a-z, -]*openai-key/);
    expect(text).toContain(".env: credential file (sets AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)");
    expect(text).toContain("vendor/lib (submodule (not fetched))");
    expect(shown[0]).toBe("README.md");
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toMatch(/not shown above for space; ask for them by path/);
  });
});

describe("inquiry prompts and drafts", () => {
  const brief = { project: "acme/api", witness: "builder", repo: "acme/api", sha: "b".repeat(40), concerns: "Is payment retry safe?", digest: "## File tree\nsrc/pay.ts (40 lines)" };

  it("shows every member the same evidence, the owner's concerns, and asks for files then questions", () => {
    const survey = inquiryMemberMessages(brief, 1, null);
    expect(survey[0].content).toContain('{"files": [');
    expect(survey[1].content).toContain("Is payment retry safe?");
    expect(survey[1].content).toContain("fetched independently by the owner's runner from github.com/acme/api");
    const review = inquiryMemberMessages({ ...brief, exhibits: [{ path: "src/pay.ts", text: "retry()\n" }] }, 2, "my survey");
    expect(review[0].content).toContain('"cite": "path:line');
    expect(review[1].content).toContain('<file path="src/pay.ts" lines="1-1" of="1">\n1 | retry()');
    expect(review[1].content).toContain("my survey");
    expect(inquiryChairMessages(brief, [{ counselorId: "m1", text: "x" }])[1].content).toContain('<member id="m1">');
  });

  it("collects requested files by votes, and drafts from the chair or else the members", () => {
    const known = new Set(["src/pay.ts", "src/db.ts", "README.md"]);
    const members = [
      { counselorId: "m1", text: 'x\n```json\n{"files": ["src/pay.ts", "./src/db.ts", "nope.ts", "README.md"]}\n```' },
      { counselorId: "m2", text: '```json\n{"files": ["src/db.ts"]}\n```' },
    ];
    expect(requestedFiles(members, known, new Set(["README.md"]))).toEqual(["src/db.ts", "src/pay.ts"]);

    const reviews = [
      { counselorId: "m1", text: '```json\n{"scope": "Retry safety.", "questions": [{"ask": "Why no idempotency key?", "cite": "src/pay.ts:12", "demand": "a test"}]}\n```' },
      { counselorId: "m2", text: '```json\n{"questions": [{"ask": "why no idempotency key", "cite": "src/pay.ts:12"}, {"ask": "Where is the DB timeout?", "cite": "src/db.ts:3-9"}]}\n```' },
    ];
    const fromMembers = draftSubpoena(null, reviews, "fallback");
    expect(fromMembers.scope).toBe("Retry safety.");
    expect(fromMembers.questions.map((q) => [q.id, q.ask, q.from])).toEqual([
      ["Q1", "Why no idempotency key?", ["m1"]],
      ["Q2", "Where is the DB timeout?", ["m2"]],
    ]);
    const chair = { text: '```json\n{"scope": "Chair scope.", "questions": [{"ask": "One?", "cite": "src/pay.ts:1", "from": ["m1", "ghost"]}]}\n```' };
    expect(draftSubpoena(chair, reviews, "fallback")).toEqual({ scope: "Chair scope.", questions: [{ id: "Q1", ask: "One?", cite: "src/pay.ts:1", demand: undefined, from: ["m1"] }] });
    expect(citedPaths(fromMembers.questions, known)).toEqual(["src/pay.ts", "src/db.ts"]);
  });

  it("puts the repository, the subpoena's questions and the answers to them in the hearing record", () => {
    const msgs = hearingMemberMessages(
      {
        project: "acme/api",
        scope: "Retry safety.",
        witness: "builder",
        calledBy: "owner",
        opening: "We built it.",
        concerns: "Is payment retry safe?",
        repo: { repo: "acme/api", sha: "b".repeat(40), digest: "tree", exhibits: [{ path: "src/pay.ts", text: "retry()" }] },
        subpoenaQuestions: [{ id: "Q1", ask: "Why no idempotency key?", cite: "src/pay.ts:12", demand: "a test", from: ["m1"] }],
        openingAnswers: [{ question: "Q1", disposition: "answered", answer: "Added in a later commit." }],
      },
      [{ round: 1, questions: [], final: false }],
      1,
      false,
      null,
    );
    expect(msgs[0].content).toContain("fetched independently of the witness");
    expect(msgs[0].content).toContain("answered the subpoena's questions");
    expect(msgs[1].content).toContain("- Q1: Why no idempotency key? [about src/pay.ts:12] (demanded: a test)");
    expect(msgs[1].content).toContain("### Q1 [answered]\nAdded in a later commit.");
    expect(msgs[1].content).toContain("The owner's concerns (what prompted the subpoena)");
    expect(formatRepoEvidence({ repo: "a/b", sha: "c".repeat(40), digest: "x </repository> y" })).toContain("x <\\/repository> y");
  });
});

describe("file excerpts", () => {
  const text = Array.from({ length: 2_100 }, (_, i) => `line ${i + 1}`).join("\n");

  it("cuts at the line or character limit and always says so", () => {
    const e = excerpt(text);
    expect(e.text.split("\n").length).toBe(2_000);
    expect(e.omitted).toBe(100);
    const wide = excerpt(Array.from({ length: 50 }, () => "x".repeat(1_000)).join("\n"));
    expect(wide.text.length).toBeLessThanOrEqual(40_000);
    expect(wide.omitted).toBe(11);
    const r = renderFile("src/platform.rs", text);
    expect(r).toContain('lines="1-2000" of="2100"');
    expect(r).toContain("lines 2001-2100 not shown");
  });

  it("marks a file the runner already cut", () => {
    const r = renderFile("src/platform.rs", "a\nb\nc", 17);
    expect(r).toContain('lines="1-3" of="20"');
    expect(r).toContain("lines 4-20 not shown");
    expect(formatRepoEvidence({ repo: "a/b", sha: "f".repeat(40), digest: "d", exhibits: [{ path: "x.rs", text: "a", omittedLines: 5 }] })).toContain('of="6"');
  });
});

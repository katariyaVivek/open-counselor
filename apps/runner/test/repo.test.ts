import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { snapshotFiles, snapshotRepo, snapshotWithDigest } from "../src/repo.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

// Secrets are assembled at runtime so none sits in the source as a literal.
let seed = 7;
const rnd = (n: number, abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") =>
  Array.from({ length: n }, () => abc[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % abc.length]).join("");
const OPENAI = `sk-proj-${rnd(48)}`;
const GH = `gh${"p"}_${rnd(36)}`;
const AWS = `AKIA${rnd(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`;

function header(name: string, size: number, flag: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write(flag, 156);
  h.write("ustar\0" + "00", 257);
  h.fill(" ", 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

function pax(records: Record<string, string>): Buffer {
  let out = "";
  for (const [k, v] of Object.entries(records)) {
    const body = ` ${k}=${v}\n`;
    let len = body.length + 1;
    while (String(len).length + body.length !== len) len = String(len).length + body.length;
    out += `${len}${body}`;
  }
  return Buffer.from(out);
}

function tarball(files: Record<string, string | Buffer>, opts: { sha?: string; top?: string } = {}): Buffer {
  const top = opts.top ?? `acme-widget-${(opts.sha ?? SHA).slice(0, 7)}`;
  const parts: Buffer[] = [];
  const g = pax({ comment: opts.sha ?? SHA });
  parts.push(header("pax_global_header", g.length, "g"), pad(g));
  parts.push(header(`${top}/`, 0, "5"));
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? Buffer.from(content) : content;
    const full = `${top}/${name}`;
    if (full.length > 100) {
      const x = pax({ path: full });
      parts.push(header("PaxHeader", x.length, "x"), pad(x));
    }
    parts.push(header(full, data.length, "0"), pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function fakeFetch(body: Buffer, seen: string[] = [], status = 200): typeof fetch {
  return (async (url: string | URL) => {
    seen.push(String(url));
    return new Response(status === 200 ? new Uint8Array(body) : "not found", { status, headers: { "content-length": String(body.length) } });
  }) as typeof fetch;
}

const FILES: Record<string, string | Buffer> = {
  "README.md": "# Widget\n\nA small service.\n",
  "package.json": '{"name":"widget","scripts":{"test":"vitest"}}\n',
  "src/index.ts": `import { client } from "./client";\nconst key = "${OPENAI}";\nexport const token = accessToken;\nexport function main() { return client(key); }\n`,
  "src/client.ts": "export function client(k: string) {\n  return fetch('https://api.example.com', { headers: { auth: k } });\n}\n",
  ".env": `DATABASE_URL=postgres://u:${rnd(12)}@db/app\nGITHUB_TOKEN=${GH}\n`,
  "config/aws.json": `{"region":"us-east-1","accessKeyId":"${AWS}"}\n`,
  [`keys/${GH}.txt`]: "a file named after a token\n",
  "deploy/id_rsa": `-----BEGIN OPENSSH PRIVATE KEY-----\n${rnd(64)}\n-----END OPENSSH PRIVATE KEY-----\n`,
  "assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
  "node_modules/left-pad/index.js": "module.exports = 1;\n",
  "package-lock.json": "{}\n",
  "big.txt": "x".repeat(600 * 1024),
  "latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
  "model.bin.txt": "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n",
  [`docs/${"deep/".repeat(20)}note.md`]: "A long path.\n",
};

async function store(files = FILES, opts: { sha?: string } = {}, seen: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "oc-repo-"));
  return { root, fetchImpl: fakeFetch(tarball(files, opts), seen) };
}

describe("repository snapshots", () => {
  it("reads the commit from the archive and classifies every file", async () => {
    const seen: string[] = [];
    const s = await store(FILES, {}, seen);
    const m = await snapshotRepo(s, { repo: "acme/widget" });
    expect(seen[0]).toBe("https://codeload.github.com/acme/widget/tar.gz/HEAD");
    expect(m.summary.sha).toBe(SHA);
    const status = Object.fromEntries(m.entries.map((e) => [e.path, e.status]));
    expect(status["README.md"]).toBe("text");
    expect(status["src/index.ts"]).toBe("text");
    expect(status[".env"]).toBe("withheld");
    expect(status["config/aws.json"]).toBe("withheld");
    expect(status["assets/logo.png"]).toBe("binary");
    expect(status["node_modules/left-pad/index.js"]).toBe("generated");
    expect(status["package-lock.json"]).toBe("lockfile");
    expect(status["big.txt"]).toBe("too-large");
    expect(status["latin1.txt"]).toBe("not-utf8");
    expect(status["model.bin.txt"]).toBe("lfs-pointer");
    expect(status[`docs/${"deep/".repeat(20)}note.md`]).toBe("text");
    // A secret-looking file name is never shown.
    expect(m.entries.some((e) => e.path.includes(GH))).toBe(false);
    expect(m.entries.find((e) => e.path.startsWith("keys/"))?.path).toBe("keys/[file name withheld 1]");
    expect(status["deploy/id_rsa"]).toBe("withheld");
    expect(m.summary.redactions.high).toBeGreaterThanOrEqual(1);
    expect(m.summary.redactions.lines.some((l) => l.path === "src/index.ts" && l.line === 2)).toBe(true);
    expect(m.entries.find((e) => e.path === ".env")?.keys).toEqual(["DATABASE_URL", "GITHUB_TOKEN"]);
  });

  it("never writes a secret value to the cache or sends one back", async () => {
    const s = await store();
    const { digest, summary } = await snapshotWithDigest(s, { repo: "acme/widget", digestChars: 90_000 });
    const files = await snapshotFiles(s, { repo: "acme/widget", sha: summary.sha, paths: ["src/index.ts", ".env", "config/aws.json", "nope.ts"], maxChars: 50_000 });
    const all: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else all.push(await readFile(p, "utf8"));
      }
    };
    await walk(s.root);
    const out = [digest, JSON.stringify(summary), JSON.stringify(files), ...all].join("\n");
    for (const secret of [OPENAI, GH, AWS, "PRIVATE KEY-----\n"]) expect(out).not.toContain(secret);
    expect(digest).toContain("[REDACTED line");
    expect(digest).toContain('<file path="src/index.ts"');
    expect(digest).toContain("export const token = accessToken;");
    expect(files.find((f) => f.path === "src/index.ts")?.text).toContain("export function main()");
    expect(files.find((f) => f.path === ".env")?.withheld).toMatch(/^withheld/);
    expect(files.find((f) => f.path === "nope.ts")?.withheld).toBe("not in the snapshot");
    expect(summary.digest.files).toBeGreaterThan(0);
  });

  it("reuses the cached snapshot for a pinned sha and refuses a different commit", async () => {
    const seen: string[] = [];
    const s = await store(FILES, {}, seen);
    await snapshotRepo(s, { repo: "acme/widget", sha: SHA });
    await snapshotRepo(s, { repo: "acme/widget", sha: SHA });
    expect(seen).toEqual([`https://codeload.github.com/acme/widget/tar.gz/${SHA}`]);

    const other = await store(FILES, { sha: "f".repeat(40) });
    await expect(snapshotRepo(other, { repo: "acme/widget", sha: SHA })).rejects.toThrow(/not the pinned/);
    expect((await readdir(other.root)).filter((d) => d.startsWith(".tmp-"))).toEqual([]);
  });

  it("refuses bad names, missing repositories and archives without a commit", async () => {
    const s = await store();
    await expect(snapshotRepo(s, { repo: "../etc" })).rejects.toThrow(/invalid repository/);
    await expect(snapshotRepo(s, { repo: "acme/widget", ref: "a/../b" })).rejects.toThrow(/invalid ref/);
    await expect(snapshotRepo({ root: s.root, fetchImpl: fakeFetch(Buffer.alloc(0), [], 404) }, { repo: "acme/gone" })).rejects.toThrow(/isn't a public repository/);
    await expect(snapshotRepo({ root: s.root, fetchImpl: fakeFetch(tarball(FILES, { sha: "not-a-sha" })) }, { repo: "acme/widget" })).rejects.toThrow(/doesn't say which commit/);
  });

  it("ignores paths that escape the snapshot", async () => {
    const s = await store({ "../../escape.txt": "x\n", "ok.txt": "fine\n" });
    const m = await snapshotRepo(s, { repo: "acme/widget" });
    expect(m.entries.map((e) => e.path)).toEqual(["ok.txt"]);
  });

  it("limits the files sent back to the size asked for", async () => {
    const s = await store({ "a.ts": "x".repeat(800) + "\n", "b.ts": "y".repeat(800) + "\n" });
    const files = await snapshotFiles(s, { repo: "acme/widget", sha: SHA, paths: ["a.ts", "b.ts"], maxChars: 1000 });
    expect(files[0].text).toBeDefined();
    expect(files[1].withheld).toMatch(/exceed/);
  });
});

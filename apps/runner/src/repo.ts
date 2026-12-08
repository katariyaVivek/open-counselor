import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import {
  buildDigest,
  excerpt,
  isHighConfidence,
  REDACTOR_VERSION,
  scanFile,
  secretInPath,
  SHA,
  SNAPSHOT_LIMITS,
  STATUS_LABEL,
  type FileStatus,
  type RepoFile,
  SNAPSHOT_PATHS,
  type SnapshotEntry,
  type SnapshotPayload,
  type SnapshotSummary,
} from "@open-counselor/core";

/**
 * Repository snapshots for oversight inquiries. A public GitHub repository is
 * downloaded as a tarball and read as a stream: each file is held in memory
 * only while it is scanned, and only the redacted result is written to disk
 * (in a cache the CLIs are never pointed at). Hard limits bound the download,
 * the unpacked size, the number of entries and the time taken.
 */

export const REPO_LIMITS = {
  compressedBytes: 60 * 1024 * 1024,
  unpackedBytes: 400 * 1024 * 1024,
  entries: 20_000,
  fileBytes: 512 * 1024,
  timeoutMs: 4 * 60_000,
  /** Snapshots kept in the cache. */
  keep: 10,
};

const GENERATED = new Set(["node_modules", "vendor", "dist", "build", "out", "target", ".next", ".nuxt", ".svelte-kit", "coverage", "__pycache__", ".venv", "venv", ".tox", ".gradle", "bower_components", ".terraform", ".git", ".cache", ".turbo", ".parcel-cache"]);
const LOCKFILE = /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|Podfile\.lock|packages\.lock\.json|flake\.lock)$/;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|psd|svgz|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|o|a|lib|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|ogg|wav|flac|sqlite3?|db|pyc|pyo|parquet|npy|pkl|onnx|pt|ckpt|safetensors)$/i;

export function defaultCacheDir(): string {
  return process.env.OC_REPO_CACHE || join(homedir(), ".cache", "open-counselor", "repos");
}

// ---------- tar, as a stream ----------

class ByteReader {
  private chunks: Buffer[] = [];
  private size = 0;
  total = 0;
  constructor(private readonly it: AsyncIterator<Buffer>, private readonly limit: number) {}

  private async fill(n: number): Promise<boolean> {
    while (this.size < n) {
      const { value, done } = await this.it.next();
      if (done) return false;
      this.chunks.push(value);
      this.size += value.length;
      this.total += value.length;
      if (this.total > this.limit) throw new Error(`the repository unpacks to more than ${Math.round(this.limit / 1024 / 1024)} MB`);
    }
    return true;
  }

  async read(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) return null;
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return out;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      const step = Math.min(left, 1024 * 1024);
      if (!(await this.read(step))) throw new Error("the archive ended early");
      left -= step;
    }
  }
}

interface TarEntry {
  path: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  /** Present for files of at most `maxData` bytes. */
  data?: Buffer;
}

function octal(buf: Buffer, start: number, len: number): number {
  const field = buf.subarray(start, start + len);
  if (field[0] & 0x80) {
    let n = 0;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i];
    return n;
  }
  const s = field.toString("latin1").replace(/\0.*$/s, "").trim();
  return s ? parseInt(s, 8) : 0;
}

const cstr = (buf: Buffer, start: number, len: number) => buf.subarray(start, start + len).toString("utf8").replace(/\0.*$/s, "");

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const text = data.toString("utf8");
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp < 0) break;
    const len = Number(text.slice(i, sp));
    if (!len) break;
    const record = text.slice(sp + 1, i + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Reads a tar stream entry by entry; `global` receives pax global headers (GitHub puts the commit there). */
async function* readTar(reader: ByteReader, maxData: number, global: (rec: Record<string, string>) => void): AsyncGenerator<TarEntry> {
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  for (;;) {
    const header = await reader.read(512);
    if (!header) return;
    if (header.every((b) => b === 0)) return;
    const size = octal(header, 124, 12);
    const flag = String.fromCharCode(header[156] || 48);
    const padded = Math.ceil(size / 512) * 512;
    if (flag === "x" || flag === "g" || flag === "L") {
      const body = await reader.read(padded);
      if (!body) throw new Error("the archive ended early");
      const data = body.subarray(0, size);
      if (flag === "g") global(paxRecords(data));
      else if (flag === "x") pax = paxRecords(data);
      else longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    const prefix = cstr(header, 345, 155);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${cstr(header, 0, 100)}` : cstr(header, 0, 100));
    longName = null;
    pax = {};
    const type = flag === "0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "1" || flag === "2" ? "link" : "other";
    if (type === "file" && size <= maxData) {
      const body = await reader.read(padded);
      if (!body) throw new Error("the archive ended early");
      yield { path: name, type, size, data: body.subarray(0, size) };
    } else {
      await reader.skip(padded);
      yield { path: name, type, size };
    }
  }
}

// ---------- snapshots ----------

export interface SnapshotManifest {
  summary: Omit<SnapshotSummary, "digest">;
  entries: SnapshotEntry[];
}

export interface RepoStore {
  /** The cache root (each snapshot is a directory under it). */
  root: string;
  fetchImpl?: typeof fetch;
}

const snapshotDir = (store: RepoStore, repo: string, sha: string) => join(store.root, repo.replace("/", "__"), `${sha}-r${REDACTOR_VERSION}`);

function safePath(p: string): string | null {
  const clean = p.replace(/^\.?\//, "");
  if (!clean || clean.length > 500 || /[\u0000-\u001f\\]/.test(clean)) return null;
  const parts = clean.split("/");
  if (parts.some((x) => x === ".." || x === "." || x === "")) return null;
  return clean;
}

function classifyText(data: Buffer): { text: string } | { status: FileStatus } {
  const head = data.subarray(0, 8000);
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return { status: "not-utf8" };
  if (head.includes(0)) return { status: "binary" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return { status: "not-utf8" };
  }
  if (text.startsWith("version https://git-lfs.github.com/spec/v1")) return { status: "lfs-pointer" };
  return { text: text.replace(/^﻿/, "") };
}

/** Downloads, scans and caches a snapshot; returns its manifest. Reuses the cache for a known sha. */
export async function snapshotRepo(store: RepoStore, req: { repo: string; ref?: string; sha?: string }, log: (m: string) => void = () => {}): Promise<SnapshotManifest> {
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(req.repo)) throw new Error("invalid repository name");
  if (req.sha !== undefined && !SHA.test(req.sha)) throw new Error("invalid commit sha");
  if (req.ref !== undefined && (!/^[A-Za-z0-9._/-]{1,200}$/.test(req.ref) || req.ref.includes(".."))) throw new Error("invalid ref");
  if (req.sha) {
    const cached = await loadManifest(store, req.repo, req.sha);
    if (cached) return cached;
  }

  const target = req.sha ?? req.ref ?? "HEAD";
  const url = `https://codeload.github.com/${req.repo}/tar.gz/${target.split("/").map(encodeURIComponent).join("/")}`;
  const signal = AbortSignal.timeout(REPO_LIMITS.timeoutMs);
  const res = await (store.fetchImpl ?? fetch)(url, { signal, redirect: "follow" });
  if (res.status === 404) throw new Error(`github.com/${req.repo} isn't a public repository, or ${req.sha ? "that commit" : req.ref ? `ref "${req.ref}"` : "it"} doesn't exist`);
  if (!res.ok || !res.body) throw new Error(`downloading github.com/${req.repo} failed: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > REPO_LIMITS.compressedBytes) throw new Error(`the repository archive is ${Math.round(declared / 1024 / 1024)} MB; at most ${REPO_LIMITS.compressedBytes / 1024 / 1024} MB`);

  let compressed = 0;
  const source = Readable.fromWeb(res.body as never);
  source.on("data", (c: Buffer) => {
    compressed += c.length;
    if (compressed > REPO_LIMITS.compressedBytes) source.destroy(new Error(`the repository archive is over ${REPO_LIMITS.compressedBytes / 1024 / 1024} MB`));
  });
  const gunzip = source.pipe(createGunzip());
  source.on("error", (err) => gunzip.destroy(err));
  const reader = new ByteReader(gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>, REPO_LIMITS.unpackedBytes);

  let sha: string | null = null;
  const tmp = join(store.root, `.tmp-${randomUUID()}`);
  await mkdir(join(tmp, "files"), { recursive: true, mode: 0o700 });
  const entries: SnapshotEntry[] = [];
  const redactions: SnapshotSummary["redactions"] = { total: 0, high: 0, possible: 0, lines: [] };
  const withheld: SnapshotSummary["withheld"] = [];
  let truncated = false;
  let hidden = 0;
  try {
    for await (const e of readTar(reader, REPO_LIMITS.fileBytes, (g) => {
      if (g.comment && SHA.test(g.comment)) sha = g.comment;
    })) {
      if (e.type === "dir" || e.type === "other") continue;
      // GitHub puts everything under one top-level directory (owner-name-sha).
      const rel = safePath(e.path.split("/").slice(1).join("/"));
      if (!rel) continue;
      if (entries.length >= REPO_LIMITS.entries) {
        truncated = true;
        break;
      }
      const name = rel.split("/").pop()!;
      const add = (status: FileStatus, extra: Partial<SnapshotEntry> = {}) => entries.push({ path: rel, bytes: e.size, status, ...extra });
      if (e.type === "link") add("link");
      else if (rel.split("/").some((seg) => GENERATED.has(seg))) add("generated");
      else if (LOCKFILE.test(name)) add("lockfile");
      else if (secretInPath(rel)) {
        const shown = `${rel.includes("/") ? `${dirname(rel)}/` : ""}[file name withheld ${++hidden}]`;
        entries.push({ path: shown, bytes: e.size, status: "withheld", reason: "the file name looks like a secret" });
        withheld.push({ path: shown, reason: "the file name looks like a secret" });
      } else if (BINARY_EXT.test(name)) add("binary");
      else if (!e.data) add("too-large");
      else {
        const kind = classifyText(e.data);
        if ("status" in kind) {
          add(kind.status);
          continue;
        }
        if (name === ".gitmodules") {
          for (const m of kind.text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
            const p = safePath(m[1]);
            if (p) entries.push({ path: p, bytes: 0, status: "submodule" });
          }
        }
        const scan = scanFile(rel, kind.text);
        for (const h of scan.hits) {
          redactions.total++;
          if (isHighConfidence(h.kinds)) redactions.high++;
          else redactions.possible++;
          if (redactions.lines.length < SNAPSHOT_LIMITS.listed) redactions.lines.push({ path: rel, line: h.line, kinds: h.kinds });
        }
        if (scan.withheld) {
          add("withheld", { reason: scan.withheld, ...(scan.keys ? { keys: scan.keys } : {}) });
          if (withheld.length < SNAPSHOT_LIMITS.listed) withheld.push({ path: rel, reason: scan.withheld, ...(scan.keys ? { keys: scan.keys } : {}) });
          continue;
        }
        const text = scan.text!;
        const file = join(tmp, "files", rel);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
        add("text", { lines: text.split("\n").length });
      }
    }
    if (!sha) throw new Error("the archive doesn't say which commit it is");
    if (req.sha && sha !== req.sha) throw new Error(`GitHub served commit ${sha}, not the pinned ${req.sha}`);
    const coverage: SnapshotSummary["coverage"] = {};
    for (const e of entries) coverage[e.status] = (coverage[e.status] ?? 0) + 1;
    const manifest: SnapshotManifest = {
      summary: { repo: req.repo, ref: req.ref ?? null, sha, redactor: REDACTOR_VERSION, fetchedAt: new Date().toISOString(), coverage, entries: entries.length, truncated, redactions, withheld },
      entries,
    };
    await writeFile(join(tmp, "manifest.json"), JSON.stringify(manifest));
    const dir = snapshotDir(store, req.repo, sha);
    await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
    log(`snapshot ${req.repo}@${(sha as string).slice(0, 12)}: ${entries.length} entries, ${redactions.total} line(s) redacted (${redactions.high} high-confidence), ${withheld.length} file(s) withheld`);
    await prune(store);
    return manifest;
  } catch (err) {
    source.destroy();
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

export async function loadManifest(store: RepoStore, repo: string, sha: string): Promise<SnapshotManifest | null> {
  try {
    return JSON.parse(await readFile(join(snapshotDir(store, repo, sha), "manifest.json"), "utf8")) as SnapshotManifest;
  } catch {
    return null;
  }
}

/** Keeps the newest REPO_LIMITS.keep snapshots. */
async function prune(store: RepoStore): Promise<void> {
  const dirs: Array<{ path: string; at: number }> = [];
  for (const repo of await readdir(store.root).catch(() => [] as string[])) {
    if (repo.startsWith(".tmp-")) continue;
    for (const snap of await readdir(join(store.root, repo)).catch(() => [] as string[])) {
      const path = join(store.root, repo, snap);
      dirs.push({ path, at: (await stat(path).catch(() => null))?.mtimeMs ?? 0 });
    }
  }
  dirs.sort((a, b) => b.at - a.at);
  for (const d of dirs.slice(REPO_LIMITS.keep)) await rm(d.path, { recursive: true, force: true });
}

async function readSnapshotFile(store: RepoStore, repo: string, sha: string, path: string): Promise<string | undefined> {
  const p = safePath(path);
  if (!p) return undefined;
  return readFile(join(snapshotDir(store, repo, sha), "files", p), "utf8").catch(() => undefined);
}

/** A snapshot's summary and digest (the owner's concerns put matching files first). */
export async function snapshotWithDigest(
  store: RepoStore,
  req: { repo: string; ref?: string; sha?: string; focus?: string; digestChars: number },
  log?: (m: string) => void,
): Promise<SnapshotPayload> {
  const m = await snapshotRepo(store, req, log);
  const texts = new Map<string, string>();
  for (const e of m.entries) {
    if (e.status !== "text") continue;
    const t = await readSnapshotFile(store, req.repo, m.summary.sha, e.path);
    if (t !== undefined) texts.set(e.path, t);
  }
  const { text, files } = buildDigest({ summary: m.summary, entries: m.entries, read: (p) => texts.get(p), focus: req.focus, budget: Math.min(req.digestChars, 200_000) });
  return {
    summary: { ...m.summary, digest: { chars: text.length, sha256: createHash("sha256").update(text).digest("hex"), files: files.length } },
    digest: text,
    paths: m.entries.filter((e) => e.status === "text").map((e) => e.path).slice(0, SNAPSHOT_PATHS),
    shown: files,
  };
}

/** Files of a snapshot, redacted, within a total size; anything not shown says why. */
export async function snapshotFiles(store: RepoStore, req: { repo: string; sha: string; paths: string[]; maxChars: number }, log?: (m: string) => void): Promise<RepoFile[]> {
  const m = await snapshotRepo(store, { repo: req.repo, sha: req.sha }, log);
  const byPath = new Map(m.entries.map((e) => [e.path, e]));
  const out: RepoFile[] = [];
  let used = 0;
  for (const path of req.paths.slice(0, SNAPSHOT_LIMITS.exhibitFiles)) {
    const e = byPath.get(path);
    if (!e) {
      out.push({ path, withheld: "not in the snapshot" });
      continue;
    }
    if (e.status !== "text") {
      out.push({ path, withheld: e.status === "withheld" ? `withheld: ${e.reason}` : STATUS_LABEL[e.status] });
      continue;
    }
    const text = await readSnapshotFile(store, req.repo, m.summary.sha, path);
    if (text === undefined) {
      out.push({ path, withheld: "missing from the runner's copy" });
      continue;
    }
    // Cut at the per-file limit; the count of lines left out goes along, so the cut is always visible.
    const cut = excerpt(text);
    if (used + cut.text.length > req.maxChars) {
      out.push({ path, withheld: "left out: the files asked for exceed what one round can show" });
      continue;
    }
    used += cut.text.length;
    out.push({ path, text: cut.text, ...(cut.omitted ? { omittedLines: cut.omitted } : {}) });
  }
  return out;
}

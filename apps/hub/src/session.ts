import { DurableObject } from "cloudflare:workers";
import {
  attachImages,
  citedPaths,
  countImages,
  draftSubpoena,
  followUpMessages,
  followUpSynthesisMessages,
  HEARING_MAX_ROUNDS,
  hearingChairMessages,
  hearingMemberMessages,
  inquiryChairMessages,
  inquiryMemberMessages,
  MAX_ROUNDS,
  opinionMessages,
  packImages,
  parseBallot,
  redact,
  reportFindings,
  requestedFiles,
  roundQuestions,
  SNAPSHOT_LIMITS,
  synthesisMessages,
  tallyVotes,
  withoutImages,
  type HearingBrief,
  type InquiryBrief,
  type RepoFile,
  type HearingRound,
  type Testimony,
  type CaseBrief,
  type CasePack,
  type ChatMessage,
  type Counselor,
  type FollowUp,
  type Mode,
  type PackManifest,
  type PriorRound,
  type TurnRecord,
} from "@open-counselor/core";
import { findCounselor, type CounselorSpec } from "./counselors/registry.js";
import { runnerHub } from "./counselors/runner.js";
import type { HubEnv } from "./env.js";
import { listTurns, recordCounselor, recordEvent, recordFollowUp, recordTurn } from "./ledger.js";
import { recordInquiryEvent } from "./inquiries.js";
import { isPaused } from "./limits.js";
import { recordQuestions, recordReport, recordTestimony } from "./oversight.js";

export const COUNSELOR_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 5;
const PACK_CHUNK = 32_000;
/** Durable Object storage takes at most 128 keys per get or put. */
const STORAGE_BATCH = 128;
/** Shared code is kept this long after a round ends, so a follow-up can still show it, then deleted. */
export const PACK_TTL_MS = 24 * 60 * 60 * 1000;

export type Phase = "opinions" | "synthesis" | "done" | "failed";

export interface SessionState {
  sessionId: string;
  mode: Mode;
  brief: CaseBrief;
  /** Who is asked in the current round, in preference order. */
  council: string[];
  /** The council as convened; follow-up rounds ask all of it or a subset. */
  convened?: string[];
  /** How to reach each council member, fixed when convened (model, effort, key). */
  specs?: Record<string, CounselorSpec>;
  phase: Phase;
  /** Counselors whose turn (opinion or error) is recorded in the current round. */
  answered: string[];
  attempts: number;
  /** Current round; absent means 1 (sessions from before follow-ups). */
  round?: number;
  /** Follow-ups so far, without their packs (those live in chunked storage). */
  followUps?: FollowUp[];
  /** Rounds whose pack was saved, so a pack that has since expired can be noted. */
  packRounds?: number[];
  /** When stored packs are deleted (epoch ms), set when a round ends. */
  cleanupAt?: number;
  /** Set when this session is an oversight hearing. */
  hearing?: HearingState;
  /** Set when this session is an inquiry: the committee drafting a subpoena from a repository. */
  inquiry?: InquiryState;
}

/**
 * An inquiry's stages: the runner's snapshot of the repository, then round 1
 * (survey: members read the digest and ask for files) and round 2 (review:
 * members propose questions), then the chair's draft.
 */
export interface InquiryState {
  project: string;
  witness: string;
  repo: string;
  ref?: string;
  concerns?: string;
  stage: "snapshot" | "survey" | "review";
  /** The commit, once the snapshot is in. */
  sha?: string;
}

/** Repository evidence as a hearing or an inquiry shows it; kept in chunked storage, not in the state. */
export interface RepoEvidence {
  repo: string;
  sha: string;
  digest: string;
  exhibits?: RepoFile[];
}

/** No runner able to read repositories: wait this long before trying again. */
const SNAPSHOT_RETRY_MS = 60_000;

export interface HearingState {
  /** Without its pack (stored with round 1's). */
  brief: Omit<HearingBrief, "pack">;
  /** One per round; testimony without its pack (stored with that round's). */
  rounds: HearingRound[];
  /** The committee asked no questions last round, so the next testimony is the last. */
  committeeDone?: boolean;
  /** The committee's report is filed. */
  reported?: boolean;
}

export interface TestifyInput {
  testimony: Omit<Testimony, "pack">;
  pack?: CasePack;
  manifest: PackManifest | null;
  seeker: string;
  redactions: string[];
}

export type TestifyResult = { ok: true; round: number; final: boolean } | { ok: false; error: string };

export interface FollowUpInput {
  /** Without its pack: passed separately, like a case's. */
  followUp: Omit<FollowUp, "round" | "pack">;
  pack?: CasePack;
  manifest: PackManifest | null;
  seeker: string;
  redactions: string[];
  /** A subset of the convened council; omitted means all of it. */
  council?: string[];
}

export type FollowUpResult = { ok: true; round: number } | { ok: false; error: string };

export interface StartInput {
  sessionId: string;
  mode: Mode;
  /** Without its pack: the pack is passed separately and kept only until the session ends. */
  brief: CaseBrief;
  pack?: CasePack;
  council: string[];
  specs?: Record<string, CounselorSpec>;
  /** Makes this session an oversight hearing; its pack goes in `pack`. */
  hearing?: Omit<HearingBrief, "pack">;
  /** Makes this session an inquiry. */
  inquiry?: Omit<InquiryState, "stage" | "sha">;
}

/**
 * One council session. Progress lives in Durable Object storage and every
 * result is written to the ledger before the step is marked complete, so a
 * crash or redeploy resumes from the last finished step (alarms retry).
 */
export class CouncilSession extends DurableObject<HubEnv> {
  async start(input: StartInput): Promise<void> {
    const existing = await this.ctx.storage.get<SessionState>("state");
    if (existing) return; // idempotent
    const { pack, hearing, inquiry, ...rest } = input;
    // Repository evidence is large: it goes in chunked storage, not the state.
    const { repo: repoEvidence, ...hearingBrief } = hearing ?? ({} as Omit<HearingBrief, "pack">);
    const state: SessionState = {
      ...rest,
      ...(hearing ? { hearing: { brief: { ...hearingBrief, pack: undefined } as HearingState["brief"], rounds: [{ round: 1, questions: [], final: false }] } } : {}),
      ...(inquiry ? { inquiry: { ...inquiry, stage: "snapshot" as const } } : {}),
      brief: { ...rest.brief, pack: undefined },
      convened: rest.council,
      phase: "opinions",
      answered: [],
      attempts: 0,
      round: 1,
      packRounds: [],
    };
    if (pack) await this.savePack(state, 1, pack);
    if (repoEvidence) await this.saveBlob("ev:hearing", repoEvidence);
    await this.ctx.storage.put("state", state);
    await recordEvent(this.env.DB, input.sessionId, "started");
    await this.ctx.storage.setAlarm(Date.now());
  }

  async status(): Promise<{
    phase: Phase;
    answered: string[];
    council: string[];
    convened: string[];
    round: number;
    hearing?: { final: boolean; committeeDone: boolean; reported: boolean };
  } | null> {
    const s = await this.ctx.storage.get<SessionState>("state");
    if (!s) return null;
    const h = s.hearing;
    return {
      phase: s.phase,
      answered: s.answered,
      council: s.council,
      convened: s.convened ?? s.council,
      round: s.round ?? 1,
      ...(h ? { hearing: { final: !!h.rounds.at(-1)?.final, committeeDone: !!h.committeeDone, reported: !!h.reported } } : {}),
    };
  }

  /**
   * The witness's testimony opens the next hearing round. It is the last one
   * when the witness rests, the committee asked nothing more, or it is round
   * HEARING_MAX_ROUNDS; that round ends in the report. Like followUp, the
   * ledger row goes in first so two racing calls can't both start a round.
   */
  async testify(input: TestifyInput): Promise<TestifyResult> {
    const state = await this.ctx.storage.get<SessionState>("state");
    const h = state?.hearing;
    if (!state || !h) return { ok: false, error: "no such hearing" };
    if (h.reported) return { ok: false, error: "the committee has filed its report, so the hearing is closed; get_hearing shows the findings" };
    if (state.phase === "failed") return { ok: false, error: "this hearing failed (no committee member answered); the owner can subpoena you again" };
    if (state.phase !== "done") return { ok: false, error: "the committee is still deliberating; wait for its questions (get_hearing), then testify" };
    const round = (state.round ?? 1) + 1;
    if (round > HEARING_MAX_ROUNDS) return { ok: false, error: "this hearing has had all its rounds" };
    const asked = h.rounds.find((r) => r.round === round - 1)?.questions ?? [];
    const ids = new Set(asked.map((q) => q.id));
    const unknown = input.testimony.answers.filter((a) => !ids.has(a.question)).map((a) => a.question);
    if (unknown.length) {
      return { ok: false, error: `not questions from the last round: ${unknown.join(", ")}. The open questions are ${asked.map((q) => q.id).join(", ") || "none"}.` };
    }
    const seen = new Set<string>();
    const twice = input.testimony.answers.filter((a) => (seen.has(a.question) ? true : (seen.add(a.question), false))).map((a) => a.question);
    if (twice.length) return { ok: false, error: `answered more than once: ${[...new Set(twice)].join(", ")}` };

    const final = input.testimony.rest || round === HEARING_MAX_ROUNDS || !!h.committeeDone;
    const notes = [
      input.testimony.statement,
      ...input.testimony.answers.map((a) => `${a.question} [${a.disposition}]: ${a.answer}${a.evidence ? `\nEvidence: ${a.evidence}` : ""}`),
    ].filter(Boolean).join("\n\n");
    try {
      await recordFollowUp(this.env.DB, {
        sessionId: state.sessionId,
        round,
        seeker: input.seeker,
        followUp: { round, notes: notes.slice(0, 60_000), question: final ? "Testimony (final round: findings and vote)" : "Testimony" },
        redactions: input.redactions,
        manifest: input.manifest,
        council: state.convened ?? state.council,
      });
    } catch {
      return { ok: false, error: `round ${round} of this hearing was already started` };
    }
    await recordTestimony(this.env.DB, state.sessionId, round, input.testimony.answers);
    if (input.pack) await this.savePack(state, round, input.pack);
    h.rounds.push({ round, testimony: { ...input.testimony, pack: undefined }, questions: [], final });
    const convened = state.convened ?? state.council;
    Object.assign(state, {
      convened,
      council: convened,
      round,
      phase: "opinions",
      answered: [],
      attempts: 0,
      cleanupAt: undefined,
    } satisfies Partial<SessionState>);
    await this.ctx.storage.put("state", state);
    await recordEvent(this.env.DB, state.sessionId, "follow_up", `round ${round}: testimony${final ? " (final)" : ""}`);
    await this.ctx.storage.setAlarm(Date.now());
    return { ok: true, round, final };
  }

  /**
   * Starts another round once the last one is done. The ledger row goes in
   * first: (session, round) is unique there, so if two follow-ups race, only
   * one starts.
   */
  async followUp(input: FollowUpInput): Promise<FollowUpResult> {
    const state = await this.ctx.storage.get<SessionState>("state");
    if (!state) return { ok: false, error: "no such session" };
    if (state.hearing) return { ok: false, error: "this session is an oversight hearing: the witness answers with testify, not follow_up" };
    if (state.phase === "failed") return { ok: false, error: "this session failed (no counselor answered), so there is nothing to follow up on; convene a new case" };
    if (state.phase !== "done") return { ok: false, error: "the council is still working on this session; wait for it to finish (get_session), then follow up" };
    const round = (state.round ?? 1) + 1;
    if (round > MAX_ROUNDS) {
      return { ok: false, error: `this session has had its ${MAX_ROUNDS - 1} follow-up rounds; convene a new case with what you've learned` };
    }
    const convened = state.convened ?? state.council;
    const council = input.council?.length ? convened.filter((id) => input.council!.includes(id)) : convened;
    if (council.length === 0) return { ok: false, error: `none of those counselors are on this council (${convened.join(", ")})` };

    const followUp: FollowUp = { ...input.followUp, round };
    try {
      await recordFollowUp(this.env.DB, {
        sessionId: state.sessionId,
        round,
        seeker: input.seeker,
        followUp,
        redactions: input.redactions,
        manifest: input.manifest,
        council,
      });
    } catch {
      return { ok: false, error: `round ${round} of this session was already started` };
    }
    if (input.pack) await this.savePack(state, round, input.pack);
    Object.assign(state, {
      convened,
      council,
      round,
      followUps: [...(state.followUps ?? []), followUp],
      phase: "opinions",
      answered: [],
      attempts: 0,
      cleanupAt: undefined,
    } satisfies Partial<SessionState>);
    await this.ctx.storage.put("state", state);
    await recordEvent(this.env.DB, state.sessionId, "follow_up", `round ${round}`);
    await this.ctx.storage.setAlarm(Date.now());
    return { ok: true, round };
  }

  async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<SessionState>("state");
    if (!state) return;
    if (state.phase === "done" || state.phase === "failed") {
      await this.cleanup();
      return;
    }

    // The owner's pause switch stops running sessions at their next step.
    if (await isPaused(this.env.DB)) {
      const round = state.round ?? 1;
      if (round > 1) await this.finish(state, "done", `round ${round} stopped: the owner paused councils; earlier rounds stand`);
      else await this.finish(state, "failed", "stopped: the owner paused councils");
      return;
    }

    state.attempts += 1;
    await this.ctx.storage.put("state", state);
    if (state.attempts > MAX_ATTEMPTS) {
      await this.finish(state, "failed", `gave up after ${MAX_ATTEMPTS} attempts in phase ${state.phase}`);
      return;
    }

    if (state.inquiry?.stage === "snapshot") {
      await this.runSnapshot(state);
      return;
    }
    if (state.phase === "opinions") await this.runOpinions(state);
    if (state.phase === "synthesis") await this.runSynthesis(state);
  }

  /** JSON values too large for one storage value, in chunks; the count goes in last. */
  private async saveBlob(key: string, value: unknown): Promise<void> {
    const json = JSON.stringify(value);
    const chunks: Array<[string, string]> = [];
    for (let i = 0, n = 0; i < json.length; i += PACK_CHUNK, n++) chunks.push([`${key}:${n}`, json.slice(i, i + PACK_CHUNK)]);
    for (let i = 0; i < chunks.length; i += STORAGE_BATCH) await this.ctx.storage.put(Object.fromEntries(chunks.slice(i, i + STORAGE_BATCH)));
    await this.ctx.storage.put(`${key}:count`, chunks.length);
  }

  private async loadBlob<T>(key: string): Promise<T | undefined> {
    const count = await this.ctx.storage.get<number>(`${key}:count`);
    if (!count) return undefined;
    const keys = Array.from({ length: count }, (_, i) => `${key}:${i}`);
    const parts = new Map<string, string>();
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) {
      for (const [k, v] of await this.ctx.storage.get<string>(keys.slice(i, i + STORAGE_BATCH))) parts.set(k, v);
    }
    return JSON.parse(keys.map((k) => parts.get(k) ?? "").join("")) as T;
  }

  /**
   * An inquiry's repository evidence, for the hearing its subpoena leads to:
   * the same digest at the same commit, and the files the committee read,
   * those the draft cites first.
   */
  async evidence(questions: Array<{ cite?: string }> = []): Promise<RepoEvidence | null> {
    const state = await this.ctx.storage.get<SessionState>("state");
    const inq = state?.inquiry;
    if (!inq?.sha) return null;
    const digest = await this.loadBlob<string>("ev:digest");
    if (digest === undefined) return null;
    const cited = citedPaths(questions, new Set((await this.loadBlob<string[]>("ev:paths")) ?? []));
    const all = (await this.loadBlob<RepoFile[]>("ev:exhibits")) ?? [];
    const first = new Set(cited);
    const ordered = [...all.filter((f) => first.has(f.path)), ...all.filter((f) => !first.has(f.path))];
    const exhibits: RepoFile[] = [];
    let used = 0;
    for (const f of ordered) {
      if (!f.text) continue;
      if (used + f.text.length > SNAPSHOT_LIMITS.exhibitChars) continue;
      used += f.text.length;
      exhibits.push(f);
    }
    return { repo: inq.repo, sha: inq.sha, digest, exhibits };
  }

  /** The runner fetches and scans the repository; the digest is kept here, the summary goes to the ledger. */
  private async runSnapshot(state: SessionState): Promise<void> {
    const inq = state.inquiry!;
    const result = await runnerHub(this.env).repoJob({
      kind: "snapshot",
      repo: inq.repo,
      ref: inq.ref,
      focus: inq.concerns,
      digestChars: SNAPSHOT_LIMITS.digestChars,
    });
    if (!result.ok || !result.snapshot) {
      const error = result.ok ? "the runner sent no snapshot" : result.error;
      if (/^no runner/.test(error) && state.attempts < MAX_ATTEMPTS) {
        await this.ctx.storage.setAlarm(Date.now() + SNAPSHOT_RETRY_MS);
        return;
      }
      await this.finish(state, "failed", `repository snapshot failed: ${redact(error).text.slice(0, 500)}`);
      return;
    }
    const { summary, digest, paths, shown } = result.snapshot;
    // The hub's own hash of what the committee reads, not the runner's.
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(digest)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    summary.digest = { ...summary.digest, chars: digest.length, sha256: hash };
    await this.saveBlob("ev:digest", digest);
    await this.saveBlob("ev:paths", paths);
    await this.saveBlob("ev:shown", shown);
    await recordInquiryEvent(this.env.DB, state.sessionId, "snapshot", summary);
    inq.sha = summary.sha;
    inq.stage = "survey";
    state.attempts = 0;
    await this.ctx.storage.put("state", state);
    const r = summary.redactions;
    await recordEvent(
      this.env.DB,
      state.sessionId,
      "snapshot",
      `github.com/${inq.repo}@${summary.sha.slice(0, 12)}: ${summary.entries} entries; ${r.total} line(s) hidden as possible secrets (${r.high} high-confidence), ${summary.withheld.length} file(s) withheld`,
    );
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** What inquiry members read: the digest, and in the review round the files they asked for. */
  private async inquiryBrief(state: SessionState): Promise<InquiryBrief> {
    const inq = state.inquiry!;
    return {
      project: inq.project,
      witness: inq.witness,
      repo: inq.repo,
      sha: inq.sha!,
      concerns: inq.concerns,
      digest: (await this.loadBlob<string>("ev:digest")) ?? "(the repository digest is missing)",
      exhibits: inq.stage === "review" ? await this.loadBlob<RepoFile[]>("ev:exhibits") : undefined,
    };
  }

  /**
   * Packs are stored per round in chunks (well under per-value limits) and
   * deleted PACK_TTL_MS after the session's last round ends.
   */
  private async savePack(state: SessionState, round: number, pack: CasePack): Promise<void> {
    const json = JSON.stringify(pack);
    const chunks: Array<[string, string]> = [];
    for (let i = 0, n = 0; i < json.length; i += PACK_CHUNK, n++) chunks.push([`pack:${round}:${n}`, json.slice(i, i + PACK_CHUNK)]);
    // Images make packs large; the count goes in last, so a partly saved pack is never read.
    for (let i = 0; i < chunks.length; i += STORAGE_BATCH) await this.ctx.storage.put(Object.fromEntries(chunks.slice(i, i + STORAGE_BATCH)));
    await this.ctx.storage.put(`pack:${round}:count`, chunks.length);
    state.packRounds = [...new Set([...(state.packRounds ?? []), round])];
  }

  private async loadPack(round: number): Promise<CasePack | undefined> {
    // Sessions from before follow-ups stored round 1 as pack:<n>.
    const legacy = round === 1 && (await this.ctx.storage.get<number>(`pack:${round}:count`)) === undefined;
    const key = (i: number | "count") => (legacy ? `pack:${i}` : `pack:${round}:${i}`);
    const count = await this.ctx.storage.get<number>(key("count"));
    if (!count) return undefined;
    const keys = Array.from({ length: count }, (_, i) => key(i));
    const parts = new Map<string, string>();
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) {
      for (const [k, v] of await this.ctx.storage.get<string>(keys.slice(i, i + STORAGE_BATCH))) parts.set(k, v);
    }
    return JSON.parse(keys.map((k) => parts.get(k) ?? "").join("")) as CasePack;
  }

  /** The case and follow-ups with whatever packs are still held, and whether any shared pack has expired. */
  private async loadRounds(state: SessionState): Promise<{ brief: CaseBrief; followUps: FollowUp[]; packLost: boolean }> {
    const packs = new Map<number, CasePack>();
    for (const round of new Set([1, ...(state.packRounds ?? [])])) {
      const pack = await this.loadPack(round);
      if (pack) packs.set(round, pack);
    }
    const packLost = (state.packRounds ?? []).some((r) => !packs.has(r));
    return {
      brief: { ...state.brief, pack: packs.get(1) },
      followUps: (state.followUps ?? []).map((f) => ({ ...f, pack: packs.get(f.round) })),
      packLost,
    };
  }

  /** Deletes stored packs once the retention time has passed and no round is running. */
  async cleanup(now = Date.now()): Promise<boolean> {
    const state = await this.ctx.storage.get<SessionState>("state");
    if (state && state.phase !== "done" && state.phase !== "failed") return false;
    if (state?.cleanupAt && now < state.cleanupAt) {
      await this.ctx.storage.setAlarm(state.cleanupAt);
      return false;
    }
    const keys = [...(await this.ctx.storage.list({ prefix: "pack:" })).keys()];
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) await this.ctx.storage.delete(keys.slice(i, i + STORAGE_BATCH));
    return true;
  }

  /** For tests: whether the session still holds pack content. */
  async holdsPack(): Promise<boolean> {
    return (await this.ctx.storage.list({ prefix: "pack:", limit: 1 })).size > 0;
  }

  /** What the counselors said last round: its synthesis, or its answers when there was none. */
  private priorRound(turns: TurnRecord[], round: number): PriorRound {
    const last = turns.filter((t) => t.round === round - 1);
    const synthesis = last.find((t) => t.kind === "synthesis");
    return {
      synthesis: synthesis?.content ?? null,
      opinions: last.filter((t) => t.kind === "opinion").map((t) => ({ counselorId: t.counselorId, text: t.content })),
    };
  }

  private async runOpinions(state: SessionState): Promise<void> {
    const round = state.round ?? 1;
    const pending = state.council.filter((id) => !state.answered.includes(id));
    const { brief, followUps, packLost } = await this.loadRounds(state);
    let messagesFor: (id: string) => ChatMessage[];
    if (state.inquiry) {
      const ibrief = await this.inquiryBrief(state);
      const turns = round > 1 ? await listTurns(this.env.DB, state.sessionId) : [];
      const ownLast = (id: string) => turns.filter((t) => t.round < round && t.kind === "opinion" && t.counselorId === id).at(-1)?.content ?? null;
      messagesFor = (id) => inquiryMemberMessages(ibrief, round, ownLast(id));
    } else if (state.hearing) {
      const { hbrief, rounds } = await this.hearingRecord(state);
      const final = !!rounds.at(-1)?.final;
      const turns = round > 1 ? await listTurns(this.env.DB, state.sessionId) : [];
      const ownLast = (id: string) => turns.filter((t) => t.round < round && t.kind === "opinion" && t.counselorId === id).at(-1)?.content ?? null;
      const images = hearingImages(hbrief, rounds);
      messagesFor = (id) => attachImages(hearingMemberMessages(hbrief, rounds, round, final, ownLast(id)), images);
    } else if (round === 1) {
      const messages = attachImages(opinionMessages(brief, state.mode), caseImages(brief, followUps));
      messagesFor = () => messages;
    } else {
      const turns = await listTurns(this.env.DB, state.sessionId);
      const prior = this.priorRound(turns, round);
      // Each counselor's own latest answer, which may be from before the last round if it sat that one out.
      const ownLast = (id: string) => turns.filter((t) => t.round < round && t.kind === "opinion" && t.counselorId === id).at(-1)?.content ?? null;
      const images = caseImages(brief, followUps);
      messagesFor = (id) => attachImages(followUpMessages(brief, state.mode, prior, followUps, ownLast(id), packLost), images);
    }

    await Promise.all(
      pending.map(async (id) => {
        const counselor = await findCounselor(this.env, id, state.specs?.[id]);
        try {
          if (!counselor) throw new Error(`counselor ${id} is no longer available`);
          await recordCounselor(this.env.DB, counselor);
          const reply = await this.ask(counselor, messagesFor(id), state.sessionId);
          await recordTurn(this.env.DB, {
            sessionId: state.sessionId,
            round,
            counselorId: id,
            kind: "opinion",
            content: redact(reply.text).text,
            model: reply.model,
            usage: reply.usage ?? null,
          });
        } catch (err) {
          await recordTurn(this.env.DB, {
            sessionId: state.sessionId,
            round,
            counselorId: id,
            kind: "error",
            content: errorMessage(err),
            model: counselor?.model ?? null,
            usage: null,
          });
        }
        state.answered.push(id);
        await this.ctx.storage.put("state", state);
      }),
    );

    const label = state.inquiry
      ? `round ${round}: ${round === 1 ? "survey of the repository" : "review and proposed questions"}`
      : state.hearing
      ? `round ${round}: committee ${round === 1 ? "questions on the opening statement" : "assessment of testimony"}`
      : round === 1 ? "round 1: independent opinions" : `round ${round}: follow-up opinions`;
    await recordEvent(this.env.DB, state.sessionId, "round_completed", label);
    state.phase = "synthesis";
    await this.ctx.storage.put("state", state);
  }

  /** The hearing record with whatever packs are still held. */
  private async hearingRecord(state: SessionState): Promise<{ hbrief: HearingBrief; rounds: HearingRound[] }> {
    const h = state.hearing!;
    const pack = (r: number) => ((state.packRounds ?? []).includes(r) || r === 1 ? this.loadPack(r) : Promise.resolve(undefined));
    const hbrief: HearingBrief = { ...h.brief, pack: await pack(1), repo: await this.loadBlob<RepoEvidence>("ev:hearing") };
    const rounds = await Promise.all(
      h.rounds.map(async (r) => (r.testimony ? { ...r, testimony: { ...r.testimony, pack: await pack(r.round) } } : r)),
    );
    return { hbrief, rounds };
  }

  /**
   * The chair consolidates the members' answers; then the hub numbers the
   * questions, or on the final round reads the findings and tallies the votes
   * and files the report. A chair answer already recorded (an earlier attempt
   * that failed later) is reused, so a retry never asks or files twice.
   */
  private async runHearingSynthesis(state: SessionState): Promise<void> {
    const h = state.hearing!;
    const round = state.round ?? 1;
    const current = h.rounds.find((r) => r.round === round)!;
    const rank = (id: string) => state.council.indexOf(id);
    const turns = await listTurns(this.env.DB, state.sessionId);
    const opinions = turns
      .filter((t) => t.round === round && t.kind === "opinion")
      .sort((a, b) => rank(a.counselorId) - rank(b.counselorId));
    const members = opinions.map((o) => ({ counselorId: o.counselorId, text: o.content }));

    if (members.length === 0 && round === 1) {
      await this.finish(state, "failed", "no committee member answered");
      return;
    }

    let chair: { counselorId: string; text: string } | null = null;
    const recorded = turns.find((t) => t.round === round && t.kind === "synthesis");
    if (recorded) chair = { counselorId: recorded.counselorId, text: recorded.content };
    else if (members.length > 1) {
      const { hbrief, rounds } = await this.hearingRecord(state);
      const messages = attachImages(hearingChairMessages(hbrief, rounds, round, current.final, members), hearingImages(hbrief, rounds));
      const errors: string[] = [];
      for (const op of opinions) {
        const counselor = await findCounselor(this.env, op.counselorId, state.specs?.[op.counselorId]);
        if (!counselor) continue;
        try {
          const reply = await this.ask(counselor, messages, state.sessionId);
          const text = redact(reply.text).text;
          await recordTurn(this.env.DB, { sessionId: state.sessionId, round, counselorId: counselor.id, kind: "synthesis", content: text, model: reply.model, usage: reply.usage ?? null });
          chair = { counselorId: counselor.id, text };
          break;
        } catch (err) {
          errors.push(`${counselor.id}: ${errorMessage(err)}`);
        }
      }
      if (!chair) {
        await recordTurn(this.env.DB, { sessionId: state.sessionId, round, counselorId: "chair", kind: "error", content: `chair failed: ${errors.join("; ")}`, model: null, usage: null });
      }
    }

    if (current.final) {
      const findings = reportFindings(chair, members);
      const ballots = Object.fromEntries(members.map((m) => [m.counselorId, parseBallot(m.text)]));
      const tally = tallyVotes(state.council, ballots);
      await recordReport(this.env.DB, { hearingId: state.sessionId, witness: h.brief.witness, round, tally, findings });
      h.reported = true;
      const outcome = tally.inconclusive ? "vote inconclusive" : tally.proposed === "none" ? "no sanction" : `proposed sanction: ${tally.proposed}, awaiting the owner`;
      await this.finish(state, "done", `round ${round}: report filed; ${findings.length} finding(s); ${outcome}`);
      return;
    }

    const first = h.rounds.reduce((n, r) => n + r.questions.length, 0) + (h.brief.subpoenaQuestions?.length ?? 0) + 1;
    const questions = roundQuestions(chair, members, first);
    await recordQuestions(this.env.DB, state.sessionId, round, questions);
    current.questions = questions;
    h.committeeDone = questions.length === 0;
    await this.finish(
      state,
      "done",
      members.length === 0
        ? `round ${round}: no committee member answered; the next testimony is final`
        : questions.length
          ? `round ${round}: ${questions.length} question(s) for the witness`
          : `round ${round}: no further questions; the next testimony is final`,
    );
  }

  /**
   * After the survey: fetch the files the committee asked for and start the
   * review round. After the review: the chair consolidates the proposed
   * questions into the draft subpoena, which the owner reads before serving.
   */
  private async runInquirySynthesis(state: SessionState): Promise<void> {
    const inq = state.inquiry!;
    const round = state.round ?? 1;
    const rank = (id: string) => state.council.indexOf(id);
    const turns = await listTurns(this.env.DB, state.sessionId);
    const opinions = turns.filter((t) => t.round === round && t.kind === "opinion").sort((a, b) => rank(a.counselorId) - rank(b.counselorId));
    const members = opinions.map((o) => ({ counselorId: o.counselorId, text: o.content }));
    if (!members.length) {
      await this.finish(state, "failed", `round ${round}: no committee member answered`);
      return;
    }

    if (round === 1) {
      const known = new Set((await this.loadBlob<string[]>("ev:paths")) ?? []);
      const shown = new Set((await this.loadBlob<string[]>("ev:shown")) ?? []);
      const paths = requestedFiles(members, known, shown);
      let exhibits: RepoFile[] = [];
      let note = paths.length ? `The committee asked for ${paths.length} file(s): ${paths.join(", ")}` : "The committee asked for no further files.";
      if (paths.length) {
        const r = await runnerHub(this.env).repoJob({ kind: "files", repo: inq.repo, sha: inq.sha!, paths, maxChars: SNAPSHOT_LIMITS.exhibitChars });
        if (r.ok) exhibits = r.files ?? [];
        else note += `. They couldn't be fetched (${redact(r.error).text.slice(0, 300)}), so the review goes on without them.`;
      }
      await this.saveBlob("ev:exhibits", exhibits);
      const convened = state.convened ?? state.council;
      try {
        await recordFollowUp(this.env.DB, {
          sessionId: state.sessionId,
          round: 2,
          seeker: "owner",
          followUp: { round: 2, notes: note, question: "Review: propose the questions the witness must answer" },
          redactions: [],
          manifest: null,
          council: convened,
        });
      } catch {
        // already recorded by an earlier attempt
      }
      Object.assign(state, { round: 2, council: convened, phase: "opinions", answered: [], attempts: 0 } satisfies Partial<SessionState>);
      inq.stage = "review";
      await this.ctx.storage.put("state", state);
      await recordEvent(this.env.DB, state.sessionId, "follow_up", `round 2: review${paths.length ? ` with ${exhibits.filter((f) => f.text).length} of ${paths.length} requested file(s)` : ""}`);
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }

    let chair: { counselorId: string; text: string } | null = null;
    const recorded = turns.find((t) => t.round === round && t.kind === "synthesis");
    if (recorded) chair = { counselorId: recorded.counselorId, text: recorded.content };
    else if (members.length > 1) {
      const messages = inquiryChairMessages(await this.inquiryBrief(state), members);
      const errors: string[] = [];
      for (const op of opinions) {
        const counselor = await findCounselor(this.env, op.counselorId, state.specs?.[op.counselorId]);
        if (!counselor) continue;
        try {
          const reply = await this.ask(counselor, messages, state.sessionId);
          const text = redact(reply.text).text;
          await recordTurn(this.env.DB, { sessionId: state.sessionId, round, counselorId: counselor.id, kind: "synthesis", content: text, model: reply.model, usage: reply.usage ?? null });
          chair = { counselorId: counselor.id, text };
          break;
        } catch (err) {
          errors.push(`${counselor.id}: ${errorMessage(err)}`);
        }
      }
      if (!chair) {
        await recordTurn(this.env.DB, { sessionId: state.sessionId, round, counselorId: "chair", kind: "error", content: `chair failed: ${errors.join("; ")}`, model: null, usage: null });
      }
    }
    const fallback = inq.concerns
      ? `Examine ${inq.project} (github.com/${inq.repo}) on the owner's concerns: ${inq.concerns}`
      : `Examine ${inq.project} (github.com/${inq.repo}): what is wrong, risky, unsupported or hidden in it.`;
    const draft = draftSubpoena(chair, members, fallback.slice(0, 4_000));
    await recordInquiryEvent(this.env.DB, state.sessionId, "drafted", draft);
    await this.finish(state, "done", `draft subpoena: ${draft.questions.length} question(s); awaiting the owner`);
  }

  private async runSynthesis(state: SessionState): Promise<void> {
    if (state.inquiry) return this.runInquirySynthesis(state);
    if (state.hearing) return this.runHearingSynthesis(state);
    const round = state.round ?? 1;
    // Council order is preference order (strongest first), so the moderator is
    // the first counselor in that order that answered, not the fastest one.
    const rank = (id: string) => state.council.indexOf(id);
    const turns = await listTurns(this.env.DB, state.sessionId);
    const opinions = turns
      .filter((t) => t.round === round && t.kind === "opinion")
      .sort((a, b) => rank(a.counselorId) - rank(b.counselorId));

    if (opinions.length === 0) {
      // A follow-up where nobody answered leaves the earlier rounds standing.
      if (round > 1) await this.finish(state, "done", `round ${round}: no counselor answered; earlier rounds stand`);
      else await this.finish(state, "failed", "no counselor produced an opinion");
      return;
    }
    if (opinions.length === 1) {
      await this.finish(state, "done", round === 1 ? "single opinion; no synthesis needed" : `round ${round}: single opinion; no synthesis needed`);
      return;
    }

    const { brief, followUps, packLost } = await this.loadRounds(state);
    const answers = opinions.map((o) => ({ counselorId: o.counselorId, text: o.content }));
    const messages = attachImages(
      round === 1
        ? synthesisMessages(brief, state.mode, answers)
        : followUpSynthesisMessages(brief, state.mode, this.priorRound(turns, round), followUps, answers, packLost),
      caseImages(brief, followUps),
    );
    const errors: string[] = [];
    // Fall back to the next counselor if the moderator fails.
    for (const op of opinions) {
      const counselor = await findCounselor(this.env, op.counselorId, state.specs?.[op.counselorId]);
      if (!counselor) continue;
      try {
        const reply = await this.ask(counselor, messages, state.sessionId);
        await recordTurn(this.env.DB, {
          sessionId: state.sessionId,
          round,
          counselorId: counselor.id,
          kind: "synthesis",
          content: redact(reply.text).text,
          model: reply.model,
          usage: reply.usage ?? null,
        });
        await this.finish(state, "done", round === 1 ? undefined : `round ${round}`);
        return;
      } catch (err) {
        errors.push(`${counselor.id}: ${errorMessage(err)}`);
      }
    }
    await recordTurn(this.env.DB, {
      sessionId: state.sessionId,
      round,
      counselorId: "moderator",
      kind: "error",
      content: `synthesis failed: ${errors.join("; ")}`,
      model: null,
      usage: null,
    });
    await this.finish(state, "done", round === 1 ? "synthesis failed; opinions available" : `round ${round}: synthesis failed; opinions available`);
  }

  /**
   * One answer from one counselor. Not every model takes images: if a call
   * with images fails (other than by timing out), it is asked once more
   * without them and told what it couldn't see, and the session's record
   * says so.
   */
  private async ask(counselor: Counselor, messages: ChatMessage[], sessionId: string) {
    const call = (m: ChatMessage[]) => counselor.respond(m, AbortSignal.timeout(counselor.timeoutMs ?? COUNSELOR_TIMEOUT_MS));
    const images = countImages(messages);
    if (!images) return call(messages);
    try {
      return await call(messages);
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) throw err;
      const why = `${counselor.id} failed with the image(s) (${errorMessage(err).slice(0, 200)}); asked again without them`;
      await recordEvent(this.env.DB, sessionId, "media_skipped", why);
      return call(withoutImages(messages, "this model didn't accept them"));
    }
  }

  private async finish(state: SessionState, phase: "done" | "failed", detail?: string): Promise<void> {
    await recordEvent(this.env.DB, state.sessionId, phase, detail);
    state.phase = phase;
    // Keep shared code for a while so a follow-up round can show it again.
    state.cleanupAt = Date.now() + PACK_TTL_MS;
    await this.ctx.storage.put("state", state);
    if (await this.holdsPack()) await this.ctx.storage.setAlarm(state.cleanupAt);
  }
}

/** Images of a case and its follow-ups, in the order the case text lists them. */
function caseImages(brief: CaseBrief, followUps: FollowUp[]) {
  return packImages([brief.pack, ...followUps.map((f) => f.pack)]);
}

/** Images of a hearing: the opening's, then each testimony's, in the order the record lists them. */
function hearingImages(brief: HearingBrief, rounds: HearingRound[]) {
  return packImages([brief.pack, ...rounds.map((r) => r.testimony?.pack)]);
}

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redact(msg).text.slice(0, 1000);
}

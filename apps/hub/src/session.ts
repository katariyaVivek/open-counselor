import { DurableObject } from "cloudflare:workers";
import {
  opinionMessages,
  redact,
  synthesisMessages,
  type CaseBrief,
  type Counselor,
  type Mode,
} from "@open-counselor/core";
import { findCounselor, type CounselorSpec } from "./counselors/registry.js";
import type { HubEnv } from "./env.js";
import { listTurns, recordCounselor, recordEvent, recordTurn } from "./ledger.js";

export const COUNSELOR_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 5;

export type Phase = "opinions" | "synthesis" | "done" | "failed";

export interface SessionState {
  sessionId: string;
  mode: Mode;
  brief: CaseBrief;
  council: string[];
  /** How to reach each council member, fixed when convened (model, effort, key). */
  specs?: Record<string, CounselorSpec>;
  phase: Phase;
  /** Counselors whose round-1 turn (opinion or error) is recorded. */
  answered: string[];
  attempts: number;
}

export interface StartInput {
  sessionId: string;
  mode: Mode;
  brief: CaseBrief;
  council: string[];
  specs?: Record<string, CounselorSpec>;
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
    const state: SessionState = { ...input, phase: "opinions", answered: [], attempts: 0 };
    await this.ctx.storage.put("state", state);
    await recordEvent(this.env.DB, input.sessionId, "started");
    await this.ctx.storage.setAlarm(Date.now());
  }

  async status(): Promise<{ phase: Phase; answered: string[]; council: string[] } | null> {
    const s = await this.ctx.storage.get<SessionState>("state");
    return s ? { phase: s.phase, answered: s.answered, council: s.council } : null;
  }

  async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<SessionState>("state");
    if (!state || state.phase === "done" || state.phase === "failed") return;

    state.attempts += 1;
    await this.ctx.storage.put("state", state);
    if (state.attempts > MAX_ATTEMPTS) {
      await this.finish(state, "failed", `gave up after ${MAX_ATTEMPTS} attempts in phase ${state.phase}`);
      return;
    }

    if (state.phase === "opinions") await this.runOpinions(state);
    if (state.phase === "synthesis") await this.runSynthesis(state);
  }

  private async runOpinions(state: SessionState): Promise<void> {
    const pending = state.council.filter((id) => !state.answered.includes(id));
    const messages = opinionMessages(state.brief, state.mode);

    await Promise.all(
      pending.map(async (id) => {
        const counselor = await findCounselor(this.env, id, state.specs?.[id]);
        try {
          if (!counselor) throw new Error(`counselor ${id} is no longer available`);
          await recordCounselor(this.env.DB, counselor);
          const reply = await this.ask(counselor, messages);
          await recordTurn(this.env.DB, {
            sessionId: state.sessionId,
            round: 1,
            counselorId: id,
            kind: "opinion",
            content: redact(reply.text).text,
            model: reply.model,
            usage: reply.usage ?? null,
          });
        } catch (err) {
          await recordTurn(this.env.DB, {
            sessionId: state.sessionId,
            round: 1,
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

    await recordEvent(this.env.DB, state.sessionId, "round_completed", "round 1: independent opinions");
    state.phase = "synthesis";
    await this.ctx.storage.put("state", state);
  }

  private async runSynthesis(state: SessionState): Promise<void> {
    // Council order is preference order (strongest first), so the moderator is
    // the first counselor in that order that answered, not the fastest one.
    const rank = (id: string) => state.council.indexOf(id);
    const opinions = (await listTurns(this.env.DB, state.sessionId))
      .filter((t) => t.round === 1 && t.kind === "opinion")
      .sort((a, b) => rank(a.counselorId) - rank(b.counselorId));

    if (opinions.length === 0) {
      await this.finish(state, "failed", "no counselor produced an opinion");
      return;
    }
    if (opinions.length === 1) {
      await this.finish(state, "done", "single opinion; no synthesis needed");
      return;
    }

    const messages = synthesisMessages(
      state.brief,
      state.mode,
      opinions.map((o) => ({ counselorId: o.counselorId, text: o.content })),
    );
    const errors: string[] = [];
    // Fall back to the next counselor if the moderator fails.
    for (const op of opinions) {
      const counselor = await findCounselor(this.env, op.counselorId, state.specs?.[op.counselorId]);
      if (!counselor) continue;
      try {
        const reply = await this.ask(counselor, messages);
        await recordTurn(this.env.DB, {
          sessionId: state.sessionId,
          round: 1,
          counselorId: counselor.id,
          kind: "synthesis",
          content: redact(reply.text).text,
          model: reply.model,
          usage: reply.usage ?? null,
        });
        await this.finish(state, "done");
        return;
      } catch (err) {
        errors.push(`${counselor.id}: ${errorMessage(err)}`);
      }
    }
    await recordTurn(this.env.DB, {
      sessionId: state.sessionId,
      round: 1,
      counselorId: "moderator",
      kind: "error",
      content: `synthesis failed: ${errors.join("; ")}`,
      model: null,
      usage: null,
    });
    await this.finish(state, "done", "synthesis failed; opinions available");
  }

  private ask(counselor: Counselor, messages: Parameters<Counselor["respond"]>[0]) {
    return counselor.respond(messages, AbortSignal.timeout(counselor.timeoutMs ?? COUNSELOR_TIMEOUT_MS));
  }

  private async finish(state: SessionState, phase: "done" | "failed", detail?: string): Promise<void> {
    await recordEvent(this.env.DB, state.sessionId, phase, detail);
    state.phase = phase;
    await this.ctx.storage.put("state", state);
  }
}

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redact(msg).text.slice(0, 1000);
}

import { recordEvent, type Actor } from "./audit.ts";
import type { Tx } from "./db.ts";

const TRANSITIONS = {
  NEW: ["COLLECTING", "SUPPLIER_APPROVAL"],
  SUPPLIER_APPROVAL: ["COLLECTING"],
  COLLECTING: ["EVALUATING"],
  EVALUATING: ["DEPT_REVIEW"],
  DEPT_REVIEW: ["DIRECTOR_REVIEW", "NO_VIABLE_OFFER"],
  DIRECTOR_REVIEW: ["APPROVED", "REJECTED"],
  NEEDS_ATTENTION: [], // left only through resumeCase
  APPROVED: [],
  REJECTED: [],
  NO_VIABLE_OFFER: [],
} as const satisfies Record<string, readonly string[]>;

export type CaseStatus = keyof typeof TRANSITIONS;

const FINAL: ReadonlySet<CaseStatus> = new Set(["APPROVED", "REJECTED", "NO_VIABLE_OFFER"]);

export class InvalidTransitionError extends Error {
  constructor(caseId: string, from: string, to: string) {
    super(`Case ${caseId} cannot go from ${from} to ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export class CaseNotFoundError extends Error {
  constructor(caseId: string) {
    super(`Case ${caseId} does not exist`);
    this.name = "CaseNotFoundError";
  }
}

export function canTransition(from: CaseStatus, to: CaseStatus): boolean {
  if (to === "NEEDS_ATTENTION") return !FINAL.has(from) && from !== "NEEDS_ATTENTION";
  return (TRANSITIONS[from] as readonly CaseStatus[]).includes(to);
}

/** The row lock makes simultaneous decisions on the same case run one after the other. */
async function lockCase(tx: Tx, caseId: string) {
  const { rows } = await tx.query<{ status: CaseStatus; previous_status: CaseStatus | null }>(
    "SELECT status, previous_status FROM cases WHERE id = $1 FOR UPDATE",
    [caseId],
  );
  if (!rows[0]) throw new CaseNotFoundError(caseId);
  return rows[0];
}

export async function transition(
  tx: Tx,
  caseId: string,
  to: CaseStatus,
  actor: Actor,
  details: Record<string, unknown> = {},
): Promise<void> {
  const { status: from } = await lockCase(tx, caseId);
  if (!canTransition(from, to)) throw new InvalidTransitionError(caseId, from, to);
  await tx.query(
    `UPDATE cases SET status = $2, previous_status = $3,
       closed_at = CASE WHEN $4::boolean THEN now() END
     WHERE id = $1`,
    [caseId, to, from, FINAL.has(to)],
  );
  await recordEvent(tx, caseId, actor, "state.changed", { ...details, from, to });
}

/** Stops a case that needs a person, recording why. */
export async function flagCase(tx: Tx, caseId: string, actor: Actor, reason: string): Promise<void> {
  await transition(tx, caseId, "NEEDS_ATTENTION", actor, { reason });
  await recordEvent(tx, caseId, actor, "error.raised", { reason });
}

/** Returns a flagged case to the state it was in before the problem. */
export async function resumeCase(tx: Tx, caseId: string, actor: Actor): Promise<CaseStatus> {
  const { status, previous_status: target } = await lockCase(tx, caseId);
  if (status !== "NEEDS_ATTENTION" || !target) {
    throw new InvalidTransitionError(caseId, status, "its previous state");
  }
  await tx.query("UPDATE cases SET status = $2, previous_status = $3 WHERE id = $1", [
    caseId,
    target,
    status,
  ]);
  await recordEvent(tx, caseId, actor, "case.retried", {});
  await recordEvent(tx, caseId, actor, "state.changed", { from: status, to: target });
  return target;
}

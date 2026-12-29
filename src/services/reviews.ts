import { recordEvent, type Actor } from "../audit.ts";
import type { Roles } from "../config.ts";
import { withTransaction, type Pool, type Tx } from "../db.ts";
import type { CaseStatus } from "../stateMachine.ts";
import type { Check, Department, Verdict } from "./rules.ts";

export const DEPARTMENTS: Department[] = ["engineering", "legal", "accounting"];
export type Role = keyof Roles;

export interface Person {
  id: string;
  name: string;
}
export const actorOf = (person: Person): Actor => ({ type: "human", id: person.id });

export interface OfferReview {
  quote_id: string;
  supplier: string;
  drive_file_id: string;
  agent_verdict: Verdict;
  agent_checks: Check[];
  final_verdict: "PASS" | "FAIL" | null;
  final_reason: string | null;
}

export interface Approval {
  role: Role;
  decision: "CONFIRMED" | "CORRECTED" | "APPROVED" | "REJECTED";
  reason: string | null;
  slack_user_id: string;
  slack_user_name: string;
  decided_at: Date;
}

export interface Correction {
  verdict: "PASS" | "FAIL";
  reason: string;
}

/**
 * recorded: saved. closed: someone decided first, or the case is not waiting for this.
 * incomplete: an offer still needs a verdict, or a change has no reason.
 */
export type Outcome = "recorded" | "closed" | "incomplete";

export async function loadReviews(db: Pool | Tx, caseId: string, department: Department) {
  const { rows } = await db.query<OfferReview>(
    `SELECT q.id AS quote_id, r.supplier_name AS supplier, q.drive_file_id,
            v.agent_verdict, v.agent_checks, v.final_verdict, v.final_reason
     FROM reviews v JOIN quotes q ON q.id = v.quote_id JOIN rfqs r ON r.id = q.rfq_id
     WHERE r.case_id = $1 AND v.department = $2 ORDER BY r.id`,
    [caseId, department],
  );
  return rows;
}

export async function loadApprovals(db: Pool | Tx, caseId: string): Promise<Approval[]> {
  const { rows } = await db.query<Approval>(
    `SELECT role, decision, reason, slack_user_id, slack_user_name, decided_at
     FROM approvals WHERE case_id = $1 ORDER BY id`,
    [caseId],
  );
  return rows;
}

/** Locks the case, so two simultaneous clicks run one after the other. */
export async function isWaitingFor(tx: Tx, caseId: string, status: CaseStatus, role: Role) {
  const { rows } = await tx.query("SELECT 1 FROM cases WHERE id = $1 AND status = $2 FOR UPDATE", [
    caseId,
    status,
  ]);
  if (rows.length === 0) return false;
  const decided = await tx.query("SELECT 1 FROM approvals WHERE case_id = $1 AND role = $2", [
    caseId,
    role,
  ]);
  return decided.rows.length === 0;
}

/** Records a department's decision. Offers without a correction keep the agent's verdict. */
export async function decideReview(
  pool: Pool,
  caseId: string,
  department: Department,
  person: Person,
  corrections: Record<string, Correction> = {},
): Promise<Outcome> {
  return withTransaction(pool, async (tx) => {
    if (!(await isWaitingFor(tx, caseId, "DEPT_REVIEW", department))) return "closed";

    const offers = (await loadReviews(tx, caseId, department)).map((offer) => {
      const correction = corrections[offer.quote_id];
      const verdict = correction?.verdict ?? offer.agent_verdict;
      const changed = verdict !== offer.agent_verdict;
      return { ...offer, verdict, changed, reason: changed ? (correction?.reason.trim() ?? "") : null };
    });
    if (offers.some((o) => o.verdict === "NEEDS_INFO" || (o.changed && !o.reason))) return "incomplete";

    for (const { quote_id, verdict, reason } of offers) {
      await tx.query(
        "UPDATE reviews SET final_verdict = $3, final_reason = $4 WHERE quote_id = $1 AND department = $2",
        [quote_id, department, verdict, reason],
      );
    }
    const changes = offers
      .filter((o) => o.changed)
      .map(({ supplier, quote_id, agent_verdict, verdict, reason }) => ({
        supplier,
        quote_id,
        from: agent_verdict,
        to: verdict,
        reason,
      }));
    const corrected = changes.length > 0;
    await tx.query(
      `INSERT INTO approvals (case_id, role, decision, slack_user_id, slack_user_name, snapshot)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [caseId, department, corrected ? "CORRECTED" : "CONFIRMED", person.id, person.name, { offers }],
    );
    await recordEvent(
      tx,
      caseId,
      actorOf(person),
      corrected ? "review.corrected" : "review.confirmed",
      { name: person.name, department, changes },
    );
    return "recorded";
  });
}

export async function recordDenied(pool: Pool, caseId: string, person: Person, role: Role) {
  await withTransaction(pool, (tx) =>
    recordEvent(tx, caseId, actorOf(person), "authorization.denied", { name: person.name, role }),
  );
}

import type { Pool, Tx } from "./db.ts";

export interface Actor {
  type: "human" | "agent" | "supplier" | "system";
  id: string;
}

export const AGENT: Actor = { type: "agent", id: "quotation-agent" };

export type AuditAction =
  | "case.created"
  | "requisition.extracted"
  | "rfq.sent"
  | "rfq.failed"
  | "rfq.expired"
  | "external_supplier.authorized"
  | "quote.received"
  | "quote.extracted"
  | "review.suggested"
  | "review.confirmed"
  | "review.corrected"
  | "proposal.created"
  | "purchase.approved"
  | "purchase.rejected"
  | "authorization.denied"
  | "state.changed"
  | "error.raised"
  | "case.retried";

/** Takes a transaction so the event is saved together with the change it describes. */
export async function recordEvent(
  tx: Tx,
  caseId: string,
  actor: Actor,
  action: AuditAction,
  details: Record<string, unknown> = {},
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_events (case_id, actor_type, actor_id, action, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [caseId, actor.type, actor.id, action, details],
  );
}

export interface AuditEvent {
  id: string;
  case_id: string;
  actor_type: Actor["type"];
  actor_id: string;
  action: AuditAction;
  details: Record<string, unknown>;
  created_at: Date;
}

export async function listEvents(pool: Pool, caseId: string): Promise<AuditEvent[]> {
  const { rows } = await pool.query<AuditEvent>(
    "SELECT * FROM audit_events WHERE case_id = $1 ORDER BY id",
    [caseId],
  );
  return rows;
}

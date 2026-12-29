import { createHash } from "node:crypto";
import { AGENT, recordEvent, type Actor } from "../audit.ts";
import { withTransaction, type Pool, type Tx } from "../db.ts";
import { assertPdf, UnreadableFileError, type DriveStore } from "../integrations/drive.ts";
import type { IncomingEmail, ListedEmail, MailStore } from "../integrations/gmail.ts";
import { logError } from "../log.ts";
import { CaseNotFoundError, flagCase, transition, type CaseStatus } from "../stateMachine.ts";

export interface QuoteDeps {
  pool: Pool;
  mail: MailStore;
  drive: DriveStore;
  casesFolderId: string;
}

interface MatchedRfq {
  id: string;
  case_id: string;
  supplier_name: string;
  supplier_email: string;
}

/** A reply to name+tag@example.com comes from name@example.com. */
const withoutTag = (address: string) => address.toLowerCase().replace(/\+[^@]*@/, "@");

async function matchRequest(pool: Pool, email: IncomingEmail): Promise<MatchedRfq | null> {
  const select = "SELECT id, case_id, supplier_name, supplier_email FROM rfqs";
  const inThread = await pool.query<MatchedRfq>(`${select} WHERE gmail_thread_id = $1`, [email.threadId]);
  if (inThread.rows[0]) return inThread.rows[0];

  const caseId = email.subject.match(/GMT-\d{4}-\d{4,}/i)?.[0].toUpperCase();
  if (!caseId) return null;
  const { rows } = await pool.query<MatchedRfq>(`${select} WHERE case_id = $1 AND sent_at IS NOT NULL`, [caseId]);
  const candidates = rows.filter((r) => withoutTag(r.supplier_email) === withoutTag(email.from));
  // Two possible suppliers means we cannot know whose quote it is.
  return candidates.length === 1 ? candidates[0]! : null;
}

/** Saves every new reply. A message that fails is tried again on the next pass. */
export async function receiveQuotes(deps: QuoteDeps): Promise<void> {
  const [inbox, spam] = await Promise.all([deps.mail.listInbox(), deps.mail.listSpam()]);
  const ids = [...inbox, ...(await repliesAmong(deps.pool, spam))];
  const { rows } = await deps.pool.query<{ gmail_message_id: string }>(
    "SELECT gmail_message_id FROM inbound_emails WHERE gmail_message_id = ANY($1)",
    [ids],
  );
  const known = new Set(rows.map((r) => r.gmail_message_id));
  for (const id of ids) {
    if (known.has(id)) continue;
    await receiveEmail(deps, id).catch((error: unknown) =>
      logError(`Email ${id} could not be processed`, error),
    );
  }
}

/**
 * Gmail sometimes sends a real quote to Spam. From there, only replies in a conversation we
 * started count: anyone can fake a sender or a case number, but not the conversation.
 */
async function repliesAmong(pool: Pool, spam: ListedEmail[]): Promise<string[]> {
  const { rows } = await pool.query<{ gmail_thread_id: string }>(
    "SELECT gmail_thread_id FROM rfqs WHERE gmail_thread_id = ANY($1)",
    [spam.map((m) => m.threadId)],
  );
  const ours = new Set(rows.map((r) => r.gmail_thread_id));
  return spam.filter((m) => ours.has(m.threadId)).map((m) => m.id);
}

/** Returns false if this email was already recorded. */
async function recordEmail(tx: Tx, email: IncomingEmail, rfqId: string | null): Promise<boolean> {
  const { rowCount } = await tx.query(
    `INSERT INTO inbound_emails (gmail_message_id, rfq_id, sender, received_at, processed_at)
     VALUES ($1, $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
    [email.id, rfqId, email.from, email.receivedAt],
  );
  return rowCount === 1;
}

async function receiveEmail(deps: QuoteDeps, id: string): Promise<void> {
  const { pool } = deps;
  const email = await deps.mail.read(id);
  const rfq = await matchRequest(pool, email);

  if (!rfq || email.automatic) {
    return withTransaction(pool, async (tx) => {
      if (!(await recordEmail(tx, email, rfq?.id ?? null)) || !rfq || email.automatic !== "bounce") return;
      await tx.query("UPDATE rfqs SET status = 'FAILED' WHERE id = $1 AND status = 'SENT'", [rfq.id]);
      const details = { to: rfq.supplier_email, reason: "The email could not be delivered" };
      await recordEvent(tx, rfq.case_id, AGENT, "rfq.failed", details);
    });
  }

  let content: Buffer | string;
  const pdf = email.pdfs[0];
  try {
    content = pdf ? await pdf.read() : email.text;
    if (typeof content !== "string") assertPdf(pdf!.name, content);
    else if (!content) throw new UnreadableFileError("The reply has no PDF and no text");
  } catch (error) {
    if (!(error instanceof UnreadableFileError)) throw error;
    return withTransaction(pool, async (tx) => {
      if (!(await recordEmail(tx, email, rfq.id))) return;
      const reason = `Unreadable quote from ${rfq.supplier_name}: ${error.message}`;
      const { rows } = await tx.query("SELECT 1 FROM cases WHERE id = $1 AND status = 'COLLECTING' FOR UPDATE", [rfq.case_id]);
      if (rows.length > 0) await flagCase(tx, rfq.case_id, AGENT, reason);
      else await recordEvent(tx, rfq.case_id, AGENT, "error.raised", { reason });
    });
  }

  const driveFileId = await deps.drive.saveQuote({
    casesFolderId: deps.casesFolderId,
    caseId: rfq.case_id,
    messageId: email.id,
    name: `${rfq.supplier_name} - ${pdf?.name ?? "email text"}`,
    content,
  });
  await withTransaction(pool, async (tx) => {
    const status = await lockStage(tx, rfq.case_id);
    if (!(await recordEmail(tx, email, rfq.id))) return;
    const late = !["NEW", "COLLECTING"].includes(status);
    const { rows } = await tx.query<{ version: number }>(
      `INSERT INTO quotes (rfq_id, version, drive_file_id, file_sha256, is_late)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4 FROM quotes WHERE rfq_id = $1
       RETURNING version`,
      [rfq.id, driveFileId, createHash("sha256").update(content).digest("hex"), late],
    );
    if (!late) await tx.query("UPDATE rfqs SET status = 'ANSWERED' WHERE id = $1", [rfq.id]);
    const supplier: Actor = { type: "supplier", id: email.from };
    await recordEvent(tx, rfq.case_id, supplier, "quote.received", {
      supplier: rfq.supplier_name,
      drive_file_id: driveFileId,
      version: rows[0]!.version,
      late,
      ignored_attachments: email.pdfs.slice(1).map((p) => p.name),
    });
  });
}

/** Locks the case and returns its status, or the one it will resume to if it is flagged. */
async function lockStage(tx: Tx, caseId: string): Promise<CaseStatus> {
  const { rows } = await tx.query<{ status: CaseStatus }>(
    `SELECT CASE status WHEN 'NEEDS_ATTENTION' THEN previous_status ELSE status END AS status
     FROM cases WHERE id = $1 FOR UPDATE`,
    [caseId],
  );
  if (!rows[0]) throw new CaseNotFoundError(caseId);
  return rows[0].status;
}

/** Closes the cases where everyone replied or the deadline passed. */
export async function closeFinishedCollections({ pool }: Pick<QuoteDeps, "pool">): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM cases c WHERE status = 'COLLECTING' AND (deadline_at <= now()
       OR NOT EXISTS (SELECT 1 FROM rfqs WHERE case_id = c.id AND status = 'SENT'))`,
  );
  for (const { id } of rows) {
    await withTransaction(pool, async (tx) => {
      if (await closeCollection(tx, id, AGENT)) return;
      await flagCase(tx, id, AGENT, "No quotes were received. Retrying gives suppliers more time");
    });
  }
}

/** Returns false, changing nothing, if there are no quotes to evaluate. */
export async function closeCollection(tx: Tx, caseId: string, actor: Actor): Promise<boolean> {
  await lockStage(tx, caseId);
  const { rows } = await tx.query<{ count: number }>(
    `SELECT count(DISTINCT q.rfq_id)::int AS count FROM quotes q JOIN rfqs r ON r.id = q.rfq_id
     WHERE r.case_id = $1 AND NOT q.is_late`,
    [caseId],
  );
  const received = rows[0]!.count;
  if (received === 0) return false;
  await transition(tx, caseId, "EVALUATING", actor, { quotes_received: received });
  const expired = await tx.query<{ supplier_email: string }>(
    "UPDATE rfqs SET status = 'EXPIRED' WHERE case_id = $1 AND status = 'SENT' RETURNING supplier_email",
    [caseId],
  );
  for (const { supplier_email } of expired.rows) {
    await recordEvent(tx, caseId, AGENT, "rfq.expired", { to: supplier_email });
  }
  return true;
}

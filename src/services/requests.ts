import { AGENT, recordEvent } from "../audit.ts";
import { withTransaction, type Pool } from "../db.ts";
import { EmailNotSentError, EmailRejectedError, type MailStore } from "../integrations/gmail.ts";
import { logError } from "../log.ts";
import type { Requisition } from "../schemas.ts";
import { flagCase, transition } from "../stateMachine.ts";

export interface RequestDeps {
  pool: Pool;
  mail: MailStore;
  deadlineMinutes: number;
}

/** One line, so data read from a document cannot add lines to the subject. */
const line = (text: string) => text.replace(/\s+/g, " ").trim();

export const requestSubject = (caseId: string, { part }: Requisition) =>
  `[${caseId}] Request for quote: ${line(part)}`;

/** The budget is left out on purpose: suppliers must not see it. */
export function requestBody(supplier: string, requisition: Requisition, deadline: Date): string {
  const { part, quantity, unit, specifications, required_date } = requisition;
  const specs = specifications.map((s) => `- ${line(s.text)}${s.mandatory ? "" : " (desirable)"}`);
  const replyBy = `${deadline.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `Hello ${supplier} team,

GMT would like to request a quote for:

Part: ${line(part)}
Quantity: ${quantity} ${line(unit)}
Required date: ${required_date}
Specifications:
${specs.join("\n")}

Please reply to this email with a PDF that includes:
- Unit price, shipping, taxes, total and currency
- Specifications of the part offered
- Delivery time in days
- Warranty and payment terms
- Quote expiration date

Reply deadline: ${replyBy}

Thank you,
GMT Purchasing
`;
}

interface PendingCase {
  id: string;
  requisition: Requisition;
  deadline_at: Date;
}
interface Rfq {
  id: string;
  supplier_name: string;
  supplier_email: string;
}

/** Emails every chosen supplier, then opens the case for replies. */
export async function sendRequests(deps: RequestDeps): Promise<void> {
  // The deadline starts with the first email, and restarts if none has gone out yet.
  const { rows } = await deps.pool.query<PendingCase>(
    `UPDATE cases c SET deadline_at = CASE
       WHEN EXISTS (SELECT 1 FROM rfqs WHERE case_id = c.id AND sent_at IS NOT NULL) THEN deadline_at
       ELSE now() + make_interval(secs => $1) END
     WHERE status = 'NEW' AND requisition IS NOT NULL
       AND EXISTS (SELECT 1 FROM rfqs WHERE case_id = c.id)
     RETURNING id, requisition, deadline_at`,
    [deps.deadlineMinutes * 60],
  );
  for (const pending of rows) await sendForCase(deps, pending);
}

async function sendForCase({ pool, mail }: RequestDeps, pending: PendingCase): Promise<void> {
  const { id: caseId, requisition, deadline_at } = pending;
  const subject = requestSubject(caseId, requisition);
  const rfqsIn = async (status: string) =>
    (
      await pool.query<Rfq>(
        "SELECT id, supplier_name, supplier_email FROM rfqs WHERE case_id = $1 AND status = $2 ORDER BY id",
        [caseId, status],
      )
    ).rows;

  const markSent = (rfq: Rfq, threadId: string) =>
    withTransaction(pool, async (tx) => {
      await tx.query(
        "UPDATE rfqs SET status = 'SENT', gmail_thread_id = $2, sent_at = now() WHERE id = $1",
        [rfq.id, threadId],
      );
      await recordEvent(tx, caseId, AGENT, "rfq.sent", { to: rfq.supplier_email, subject });
    });

  const flagUncertain = (rfq: Rfq) =>
    withTransaction(pool, (tx) =>
      flagCase(
        tx,
        caseId,
        AGENT,
        `It is not certain that the request to ${rfq.supplier_email} was sent. Check the Sent folder: retrying sends it again`,
      ),
    );

  // Emails run one at a time, so SENDING here means an earlier attempt was cut short.
  for (const rfq of await rfqsIn("SENDING")) {
    const sent = await mail.findSent(rfq.supplier_email, subject);
    if (!sent) return flagUncertain(rfq);
    await markSent(rfq, sent.threadId);
  }

  for (const rfq of await rfqsIn("PENDING")) {
    await pool.query("UPDATE rfqs SET status = 'SENDING' WHERE id = $1", [rfq.id]);
    try {
      const text = requestBody(rfq.supplier_name, requisition, deadline_at);
      const { threadId } = await mail.send({ to: rfq.supplier_email, subject, text });
      await markSent(rfq, threadId);
    } catch (error) {
      if (error instanceof EmailNotSentError) {
        await pool.query("UPDATE rfqs SET status = 'PENDING' WHERE id = $1", [rfq.id]);
        throw error; // logged by the worker; the next pass tries again
      }
      if (!(error instanceof EmailRejectedError)) {
        logError(`Case ${caseId}: uncertain result sending an email`, error);
        return flagUncertain(rfq);
      }
      await withTransaction(pool, async (tx) => {
        await tx.query("UPDATE rfqs SET status = 'FAILED' WHERE id = $1", [rfq.id]);
        const details = { to: rfq.supplier_email, reason: error.message };
        await recordEvent(tx, caseId, AGENT, "rfq.failed", details);
      });
    }
  }

  await withTransaction(pool, async (tx) => {
    const { rowCount } = await tx.query("SELECT 1 FROM rfqs WHERE case_id = $1 AND sent_at IS NOT NULL", [caseId]);
    if (!rowCount) return flagCase(tx, caseId, AGENT, "No request could be sent to any supplier");
    await transition(tx, caseId, "COLLECTING", AGENT, { requests_sent: rowCount });
  });
}

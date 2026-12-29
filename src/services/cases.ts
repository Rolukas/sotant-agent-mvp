import { AGENT, recordEvent, type Actor } from "../audit.ts";
import type { Criteria } from "../config.ts";
import type { Tx } from "../db.ts";
import { resumeCase, type CaseStatus } from "../stateMachine.ts";

/** Creates a case for a Drive file, or returns null if that file already has one. */
export async function createCase(
  tx: Tx,
  driveFileId: string,
  criteria: Criteria,
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO cases (id, drive_file_id, status, criteria)
     SELECT 'GMT-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' ||
            CASE WHEN n < 10000 THEN lpad(n::text, 4, '0') ELSE n::text END,
            $1, 'NEW', $2
     FROM (SELECT nextval('case_number_seq') AS n
           WHERE NOT EXISTS (SELECT 1 FROM cases WHERE drive_file_id = $1)) AS next
     ON CONFLICT (drive_file_id) DO NOTHING
     RETURNING id`,
    [driveFileId, criteria],
  );
  const id = rows[0]?.id;
  if (!id) return null;
  await recordEvent(tx, id, AGENT, "case.created", { drive_file_id: driveFileId });
  return id;
}

/** A person decided to continue a flagged case. */
export async function retryCase(
  tx: Tx,
  caseId: string,
  actor: Actor,
  deadlineMinutes: number,
): Promise<CaseStatus> {
  const status = await resumeCase(tx, caseId, actor);
  // Emails with an uncertain result: the person has checked the Sent folder.
  await tx.query("UPDATE rfqs SET status = 'PENDING' WHERE case_id = $1 AND status = 'SENDING'", [caseId]);
  if (status === "COLLECTING") {
    // Without more time, a case with no quotes would be flagged again at once.
    await tx.query(
      `UPDATE cases c SET deadline_at = now() + make_interval(secs => $2)
       WHERE id = $1 AND deadline_at <= now() AND NOT EXISTS (
         SELECT 1 FROM quotes q JOIN rfqs r ON r.id = q.rfq_id WHERE r.case_id = c.id)`,
      [caseId, deadlineMinutes * 60],
    );
  }
  return status;
}

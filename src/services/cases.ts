import { AGENT, recordEvent } from "../audit.ts";
import type { Criteria } from "../config.ts";
import type { Tx } from "../db.ts";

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

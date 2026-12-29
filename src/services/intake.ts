import { AGENT, recordEvent } from "../audit.ts";
import type { Criteria } from "../config.ts";
import { withTransaction, type Pool } from "../db.ts";
import type { DocumentReader } from "../integrations/claude.ts";
import { UnreadableFileError, type DriveStore } from "../integrations/drive.ts";
import { logError } from "../log.ts";
import { checkRequisition, type Requisition } from "../schemas.ts";
import { flagCase } from "../stateMachine.ts";
import { createCase } from "./cases.ts";
import { parseSuppliers, selectSuppliers, SupplierListError } from "./suppliers.ts";

export interface IntakeDeps {
  pool: Pool;
  drive: DriveStore;
  reader: DocumentReader;
  requisitionsFolderId: string;
  suppliersFileId: string;
  loadCriteria: () => Criteria;
}

/** Creates a case for every file in the requisitions folder that has none. */
export async function discoverRequisitions(deps: IntakeDeps): Promise<string[]> {
  const files = await deps.drive.listFiles(deps.requisitionsFolderId);
  if (files.length === 0) return [];
  const { rows } = await deps.pool.query<{ drive_file_id: string }>(
    "SELECT drive_file_id FROM cases WHERE drive_file_id = ANY($1)",
    [files.map((f) => f.id)],
  );
  const known = new Set(rows.map((r) => r.drive_file_id));
  const criteria = deps.loadCriteria();
  const created: string[] = [];
  for (const file of files) {
    if (known.has(file.id)) continue;
    const id = await withTransaction(deps.pool, (tx) => createCase(tx, file.id, criteria));
    if (id) created.push(id);
  }
  return created;
}

interface NewCase {
  id: string;
  drive_file_id: string;
  requisition: Requisition | null;
  criteria: Criteria;
}

/** Reads each new requisition and chooses who to ask. Block 3 then sends the emails. */
export async function prepareNewCases(deps: IntakeDeps): Promise<void> {
  const { rows } = await deps.pool.query<NewCase>(
    `SELECT id, drive_file_id, requisition, criteria FROM cases c
     WHERE status = 'NEW' AND NOT EXISTS (SELECT 1 FROM rfqs WHERE case_id = c.id)
     ORDER BY created_at`,
  );
  for (const newCase of rows) {
    try {
      await prepareCase(deps, newCase);
    } catch (error) {
      logError(`Case ${newCase.id} could not be prepared`, error);
      // Only known messages go to the case; others could carry internal details.
      const known = error instanceof UnreadableFileError || error instanceof SupplierListError;
      const reason = known ? error.message : "The requisition could not be processed; see the logs";
      await withTransaction(deps.pool, (tx) => flagCase(tx, newCase.id, AGENT, reason));
    }
  }
}

async function prepareCase(deps: IntakeDeps, newCase: NewCase): Promise<void> {
  const requisition = newCase.requisition ?? (await readRequisition(deps, newCase));
  if (!requisition) return;

  const all = parseSuppliers(await deps.drive.readSheetAsCsv(deps.suppliersFileId));
  const chosen = selectSuppliers(all, requisition.category, newCase.criteria.suppliers.max_contacted);

  await withTransaction(deps.pool, async (tx) => {
    if (chosen.length === 0) {
      const reason = `No active supplier on the list for the category "${requisition.category}"`;
      return flagCase(tx, newCase.id, AGENT, reason);
    }
    for (const { name, email } of chosen) {
      await tx.query(
        `INSERT INTO rfqs (case_id, supplier_name, supplier_email, source, status)
         VALUES ($1, $2, $3, 'approved_list', 'PENDING')
         ON CONFLICT (case_id, supplier_email) DO NOTHING`,
        [newCase.id, name, email],
      );
    }
  });
}

/** Returns null if the requisition is incomplete, after flagging the case. */
async function readRequisition(deps: IntakeDeps, { id, drive_file_id }: NewCase) {
  const pdf = await deps.drive.readAsPdf(drive_file_id);
  const { data, trace } = await deps.reader.readRequisition(pdf);
  const check = checkRequisition(data, new Date().toISOString().slice(0, 10));

  return withTransaction(deps.pool, async (tx) => {
    await recordEvent(tx, id, AGENT, "requisition.extracted", { ...trace, data });
    if (!check.ok) {
      // Not saved on the case, so a retry reads the corrected document again.
      await flagCase(tx, id, AGENT, `Incomplete requisition: ${check.problems.join("; ")}`);
      return null;
    }
    await tx.query("UPDATE cases SET requisition = $2 WHERE id = $1", [id, check.requisition]);
    return check.requisition;
  });
}

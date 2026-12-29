import type { Pool } from "../db.ts";
import type { Messenger, SlackMessage } from "../integrations/slack.ts";
import { logError } from "../log.ts";
import { directorMessage, errorMessage, resultMessage, reviewMessage } from "./messages.ts";
import { loadCase, saveDocument, type ProposalDeps } from "./proposal.ts";
import { DEPARTMENTS, loadApprovals, loadReviews } from "./reviews.ts";
import type { Department } from "./rules.ts";

export interface NotificationDeps extends ProposalDeps {
  messenger: Messenger;
}

/**
 * Posts whatever each case still has to announce. A message is recorded right after it is
 * posted: a crash in between can repeat it, but never lose it, and only one decision counts.
 */
export async function postPendingMessages(deps: NotificationDeps): Promise<void> {
  const { rows } = await deps.pool.query<{ case_id: string; kind: string; reason: string | null }>(
    `SELECT p.case_id, p.kind, p.reason FROM (
       SELECT id AS case_id, 'review:' || department AS kind, NULL AS reason, created_at, n
       FROM cases, unnest($1::text[]) WITH ORDINALITY AS d(department, n) WHERE status = 'DEPT_REVIEW'
       UNION ALL
       SELECT id, 'director', NULL, created_at, 10 FROM cases WHERE status = 'DIRECTOR_REVIEW'
       UNION ALL
       SELECT id, 'result', NULL, created_at, 20 FROM cases
       WHERE status IN ('APPROVED', 'REJECTED', 'NO_VIABLE_OFFER')
       UNION ALL
       SELECT case_id, 'error:' || id, details->>'reason', created_at, 0
       FROM audit_events WHERE action = 'error.raised'
     ) p
     WHERE NOT EXISTS (SELECT 1 FROM slack_messages m WHERE m.case_id = p.case_id AND m.kind = p.kind)
     ORDER BY p.created_at, p.n`,
    [DEPARTMENTS],
  );
  for (const { case_id, kind, reason } of rows) {
    try {
      if (kind === "result") await addDecisionToDocument(deps, case_id);
      const message =
        kind.startsWith("error:") ? errorMessage(case_id, reason ?? "Unknown error") : await render(deps.pool, case_id, kind);
      const ts = await deps.messenger.post(message);
      await deps.pool.query(
        "INSERT INTO slack_messages (case_id, kind, ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [case_id, kind, ts],
      );
    } catch (error) {
      logError(`Case ${case_id}: the "${kind}" message could not be posted`, error);
    }
  }
}

async function render(pool: Pool, caseId: string, kind: string): Promise<SlackMessage> {
  const [record, approvals] = await Promise.all([loadCase(pool, caseId), loadApprovals(pool, caseId)]);
  if (!record) throw new Error(`Case ${caseId} does not exist`);
  if (kind === "director") return directorMessage(record, approvals);
  if (kind === "result") return resultMessage(record, approvals);
  const department = kind.replace("review:", "") as Department;
  const offers = await loadReviews(pool, caseId, department);
  return reviewMessage(record, department, offers, approvals.find((a) => a.role === department));
}

async function addDecisionToDocument(deps: NotificationDeps, caseId: string): Promise<void> {
  const record = await loadCase(deps.pool, caseId);
  if (record?.proposal?.document_id) await saveDocument(deps, { ...record, proposal: record.proposal });
}

/** Shows the current state of a message already posted, for example without its buttons. */
export async function refreshMessage(pool: Pool, messenger: Messenger, caseId: string, kind: string) {
  const { rows } = await pool.query<{ ts: string }>(
    "SELECT ts FROM slack_messages WHERE case_id = $1 AND kind = $2",
    [caseId, kind],
  );
  if (rows[0]) await messenger.update(rows[0].ts, await render(pool, caseId, kind));
}

import { AGENT, recordEvent } from "../audit.ts";
import type { Criteria } from "../config.ts";
import { withTransaction, type Pool } from "../db.ts";
import type { DocumentReader } from "../integrations/claude.ts";
import { UnreadableFileError, type DriveStore } from "../integrations/drive.ts";
import { logError } from "../log.ts";
import type { Requisition } from "../schemas.ts";
import { flagCase, transition } from "../stateMachine.ts";
import { evaluateQuote, MissingRateError, type Department } from "./rules.ts";

export interface EvaluationDeps {
  pool: Pool;
  drive: DriveStore;
  reader: DocumentReader;
  loadCriteria: () => Criteria;
}

interface EvaluatingCase {
  id: string;
  requisition: Requisition;
  criteria: Criteria;
}
interface PendingQuote {
  id: string;
  supplier_name: string;
  drive_file_id: string;
}

/** Reads and pre-reviews the quotes of every closed collection, then hands them to people. */
export async function evaluateCases(deps: EvaluationDeps): Promise<void> {
  const { rows } = await deps.pool.query<EvaluatingCase>(
    "SELECT id, requisition, criteria FROM cases WHERE status = 'EVALUATING' ORDER BY created_at",
  );
  for (const evaluating of rows) await evaluateCase(deps, evaluating);
}

async function evaluateCase(deps: EvaluationDeps, evaluating: EvaluatingCase): Promise<void> {
  const { pool } = deps;
  const criteria = await withNewRates(deps, evaluating);
  // The latest version from each supplier, skipping those already reviewed before a retry.
  const { rows: quotes } = await pool.query<PendingQuote>(
    `SELECT * FROM (
       SELECT DISTINCT ON (q.rfq_id) q.id, r.supplier_name, q.drive_file_id
       FROM quotes q JOIN rfqs r ON r.id = q.rfq_id
       WHERE r.case_id = $1 AND NOT q.is_late
       ORDER BY q.rfq_id, q.version DESC) latest
     WHERE NOT EXISTS (SELECT 1 FROM reviews WHERE quote_id = latest.id)`,
    [evaluating.id],
  );

  const results = await Promise.allSettled(
    quotes.map((quote) => reviewQuote(deps, { ...evaluating, criteria }, quote)),
  );
  const problems = results.flatMap((result, i) => {
    if (result.status === "fulfilled") return [];
    const { supplier_name } = quotes[i]!;
    logError(`Case ${evaluating.id}: the quote from ${supplier_name} failed`, result.reason);
    const error: unknown = result.reason;
    const known = error instanceof UnreadableFileError || error instanceof MissingRateError;
    return [`${supplier_name}: ${known ? error.message : "could not be read; see the logs"}`];
  });

  await withTransaction(pool, (tx) =>
    problems.length > 0
      ? flagCase(tx, evaluating.id, AGENT, `Quotes not evaluated. ${problems.join(". ")}`)
      : transition(tx, evaluating.id, "DEPT_REVIEW", AGENT),
  );
}

/**
 * A case keeps the rules it started with. Exchange rates are the exception: one added
 * later is what lets a case stopped for a missing rate continue.
 */
async function withNewRates({ pool, loadCriteria }: EvaluationDeps, { id, criteria }: EvaluatingCase) {
  const current = loadCriteria();
  if (current.base_currency !== criteria.base_currency) return criteria;
  const added = Object.keys(current.exchange_rates.to_base).filter(
    (currency) => !(currency in criteria.exchange_rates.to_base),
  );
  if (added.length === 0) return criteria;
  const updated: Criteria = {
    ...criteria,
    exchange_rates: {
      as_of: current.exchange_rates.as_of,
      to_base: { ...current.exchange_rates.to_base, ...criteria.exchange_rates.to_base },
    },
  };
  await pool.query("UPDATE cases SET criteria = $2 WHERE id = $1", [id, updated]);
  return updated;
}

async function reviewQuote(
  { pool, drive, reader }: EvaluationDeps,
  { id: caseId, requisition, criteria }: EvaluatingCase,
  { id: quoteId, supplier_name: supplier, drive_file_id }: PendingQuote,
): Promise<void> {
  const pdf = await drive.readAsPdf(drive_file_id);
  const [quote, terms] = await Promise.all([
    reader.readQuote(pdf, requisition),
    reader.readTerms(pdf, criteria.rules.unacceptable_clauses),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const { reviews, cost } = evaluateQuote(quote.data, terms.data, requisition, criteria, today);
  const extracted = { ...quote.data, terms: terms.data };

  await withTransaction(pool, async (tx) => {
    await tx.query("UPDATE quotes SET extracted = $2, normalized_total = $3 WHERE id = $1", [
      quoteId,
      extracted,
      cost?.toFixed(2) ?? null,
    ]);
    const source = { quote_id: quoteId, supplier };
    const traces = [quote.trace, terms.trace];
    await recordEvent(tx, caseId, AGENT, "quote.extracted", { ...source, traces, data: extracted });
    for (const department of Object.keys(reviews) as Department[]) {
      const { verdict, checks } = reviews[department];
      await tx.query(
        `INSERT INTO reviews (quote_id, department, agent_verdict, agent_checks)
         VALUES ($1, $2, $3, $4)`,
        [quoteId, department, verdict, JSON.stringify(checks)], // pg would send an array as a Postgres array
      );
      await recordEvent(tx, caseId, AGENT, "review.suggested", { ...source, department, verdict, checks });
    }
  });
}

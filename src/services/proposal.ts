import { Decimal } from "decimal.js";
import { AGENT, listEvents, recordEvent } from "../audit.ts";
import type { Criteria } from "../config.ts";
import { withTransaction, type Pool } from "../db.ts";
import type { DriveStore } from "../integrations/drive.ts";
import { logError } from "../log.ts";
import type { ExtractedQuote, Requisition } from "../schemas.ts";
import { transition, type CaseStatus } from "../stateMachine.ts";
import { renderProposal } from "./proposalDocument.ts";
import {
  actorOf,
  DEPARTMENTS,
  isWaitingFor,
  loadApprovals,
  loadReviews,
  type OfferReview,
  type Outcome,
  type Person,
} from "./reviews.ts";
import type { Department } from "./rules.ts";
import { rankOffers } from "./scoring.ts";

export interface ProposalDeps {
  pool: Pool;
  drive: DriveStore;
  casesFolderId: string;
}

export interface ProposedOffer {
  quote_id: string;
  supplier: string;
  drive_file_id: string;
  file_sha256: string;
  /** Before tax, in the base currency. */
  cost: string;
  currency: string;
  delivery_days: number | null;
  warranty_months: number | null;
  credit_days: number | null;
  valid_until: string | null;
  score: string;
}
export interface ExcludedOffer {
  supplier: string;
  drive_file_id: string;
  reasons: string[];
}
/** What the director decides on. Saved with the case, so it cannot change afterwards. */
export interface Proposal {
  /** Null if no offer is viable; there is no document or approval then. */
  document_id: string | null;
  recommendation: ProposedOffer | null;
  explanation: string;
  alternatives: ProposedOffer[];
  excluded: ExcludedOffer[];
  warnings: string[];
}

export interface CaseRecord {
  id: string;
  status: CaseStatus;
  requisition: Requisition;
  criteria: Criteria;
  proposal: Proposal | null;
}

interface QuoteRow {
  id: string;
  supplier_name: string;
  source: "approved_list" | "external";
  drive_file_id: string;
  file_sha256: string;
  extracted: ExtractedQuote;
  normalized_total: string | null;
}

export async function loadCase(pool: Pool, caseId: string): Promise<CaseRecord | undefined> {
  const { rows } = await pool.query<CaseRecord>(
    "SELECT id, status, requisition, criteria, proposal FROM cases WHERE id = $1",
    [caseId],
  );
  return rows[0];
}

/** Turns every case with its three department decisions into a proposal for the director. */
export async function createProposals(deps: ProposalDeps): Promise<void> {
  const { rows } = await deps.pool.query<{ id: string }>(
    `SELECT id FROM cases c WHERE status = 'DEPT_REVIEW' AND
       (SELECT count(*) FROM approvals WHERE case_id = c.id AND role <> 'director') = $1
     ORDER BY created_at`,
    [DEPARTMENTS.length],
  );
  for (const { id } of rows) {
    // One case must not block the others; the next pass tries again.
    await createProposal(deps, id).catch((error: unknown) =>
      logError(`Case ${id}: the proposal could not be created`, error),
    );
  }
}

async function createProposal(deps: ProposalDeps, caseId: string): Promise<void> {
  const { pool } = deps;
  const found = (await loadCase(pool, caseId))!;
  const { rows: quotes } = await pool.query<QuoteRow>(
    `SELECT q.id, r.supplier_name, r.source, q.drive_file_id, q.file_sha256, q.extracted, q.normalized_total
     FROM quotes q JOIN rfqs r ON r.id = q.rfq_id
     WHERE r.case_id = $1 AND EXISTS (SELECT 1 FROM reviews WHERE quote_id = q.id) ORDER BY r.id`,
    [caseId],
  );
  const reviews = await loadAllReviews(pool, caseId);
  const proposal = buildProposal(quotes, reviews, found.criteria);

  if (proposal.recommendation) {
    // Before the transition: the director is only asked once the document exists.
    proposal.document_id = await saveDocument(deps, { ...found, proposal });
  }

  await withTransaction(pool, async (tx) => {
    const ranked = [proposal.recommendation, ...proposal.alternatives].filter((o) => o !== null);
    for (const { quote_id, score } of ranked) {
      await tx.query("UPDATE quotes SET score = $2 WHERE id = $1", [quote_id, score]);
    }
    await tx.query("UPDATE cases SET proposal = $2 WHERE id = $1", [caseId, proposal]);
    if (proposal.recommendation) {
      await recordEvent(tx, caseId, AGENT, "proposal.created", {
        drive_file_id: proposal.document_id,
        recommended: proposal.recommendation.supplier,
        ranking: ranked.map(({ supplier, score }) => ({ supplier, score })),
      });
    }
    await transition(tx, caseId, proposal.recommendation ? "DIRECTOR_REVIEW" : "NO_VIABLE_OFFER", AGENT);
  });
}

export type ReviewsByDepartment = Record<Department, OfferReview[]>;

async function loadAllReviews(pool: Pool, caseId: string): Promise<ReviewsByDepartment> {
  const [engineering, legal, accounting] = await Promise.all([
    loadReviews(pool, caseId, "engineering"),
    loadReviews(pool, caseId, "legal"),
    loadReviews(pool, caseId, "accounting"),
  ]);
  return { engineering, legal, accounting };
}

const DEPARTMENT_NAMES: Record<Department, string> = {
  engineering: "Engineering",
  legal: "Legal",
  accounting: "Accounting",
};

export function buildProposal(
  quotes: QuoteRow[],
  reviews: ReviewsByDepartment,
  { weights, suppliers, base_currency: currency }: Criteria,
): Proposal {
  const excluded: ExcludedOffer[] = [];
  const viable: QuoteRow[] = [];
  for (const quote of quotes) {
    const reasons = DEPARTMENTS.flatMap((department) => {
      const review = reviews[department].find((r) => r.quote_id === quote.id);
      if (review?.final_verdict === "PASS") return [];
      // A person's reason replaces the agent's checks.
      const failed = review?.agent_checks.filter((c) => c.verdict === "FAIL") ?? [];
      const why = review?.final_reason ?? failed.map((c) => `${c.rule}: ${c.reason}`).join("; ");
      return [`${DEPARTMENT_NAMES[department]} — ${why || "not approved"}`];
    });
    if (reasons.length === 0 && quote.normalized_total === null) {
      reasons.push("Its price or shipping is missing, so it cannot be compared");
    }
    if (reasons.length === 0) viable.push(quote);
    else excluded.push({ supplier: quote.supplier_name, drive_file_id: quote.drive_file_id, reasons });
  }

  const ranking = rankOffers(
    viable.map((quote) => ({
      id: quote.id,
      cost: new Decimal(quote.normalized_total!),
      deliveryDays: quote.extracted.delivery_days,
      warrantyMonths: quote.extracted.warranty_months,
      creditDays: quote.extracted.credit_days,
    })),
    weights,
  ).map((offer): ProposedOffer => {
    const quote = viable.find((q) => q.id === offer.id)!;
    return {
      quote_id: quote.id,
      supplier: quote.supplier_name,
      drive_file_id: quote.drive_file_id,
      file_sha256: quote.file_sha256,
      cost: offer.cost.toFixed(2),
      currency,
      delivery_days: offer.deliveryDays,
      warranty_months: offer.warrantyMonths,
      credit_days: offer.creditDays,
      valid_until: quote.extracted.valid_until,
      score: offer.score.toString(),
    };
  });
  const [recommendation = null, ...alternatives] = ranking;

  const warnings: string[] = [];
  if (recommendation) {
    if (quotes.length < suppliers.min_recommended_quotes) {
      warnings.push(`Only ${quotes.length} quote was received (${suppliers.min_recommended_quotes} recommended).`);
    }
    if (alternatives.length === 0) warnings.push("Only one offer meets every requirement.");
    if (viable.find((q) => q.id === recommendation.quote_id)?.source === "external") {
      warnings.push(`${recommendation.supplier} is not on GMT's approved supplier list.`);
    }
    warnings.push(
      recommendation.valid_until
        ? `The recommended quote is valid until ${recommendation.valid_until}.`
        : "The recommended quote does not state until when it is valid.",
    );
  }
  return {
    document_id: null,
    recommendation,
    explanation: explain(recommendation, alternatives, excluded),
    alternatives,
    excluded,
    warnings,
  };
}

/** Written by code from the results, so it can never claim something the numbers do not show. */
function explain(best: ProposedOffer | null, others: ProposedOffer[], excluded: ExcludedOffer[]): string {
  if (!best) return "No offer meets every requirement.";
  if (others.length === 0) return `${best.supplier} is the only offer that meets every requirement.`;
  const sentences = [
    `${best.supplier} has the best score, ${best.score} of 100, among the ${others.length + 1} offers that meet every requirement.`,
  ];
  const cheapest = others.reduce((a, b) => (new Decimal(b.cost).lt(a.cost) ? b : a));
  const difference = new Decimal(best.cost).minus(cheapest.cost);
  if (difference.lte(0)) {
    sentences.push("No other compliant offer costs less.");
  } else {
    const advantages: string[] = [];
    const [days, otherDays] = [best.delivery_days, cheapest.delivery_days];
    if (days !== null && otherDays !== null && days < otherDays) {
      advantages.push(`delivers ${otherDays - days} days sooner`);
    }
    const months = (best.warranty_months ?? 0) - (cheapest.warranty_months ?? 0);
    if (months > 0) advantages.push(`has ${months} more months of warranty`);
    const credit = (best.credit_days ?? 0) - (cheapest.credit_days ?? 0);
    if (credit > 0) advantages.push(`gives ${credit} more days to pay`);
    const but = advantages.length > 0 ? `, but it ${advantages.join(" and ")}` : "";
    sentences.push(`It costs ${difference.toFixed(2)} ${best.currency} more than ${cheapest.supplier}${but}.`);
  }
  if (excluded.length > 0) {
    sentences.push(`Excluded for not meeting the requirements: ${excluded.map((o) => o.supplier).join(", ")}.`);
  }
  return sentences.join(" ");
}

/** Creates the document, or replaces its content if it already exists. */
export async function saveDocument(
  { pool, drive, casesFolderId }: ProposalDeps,
  record: CaseRecord & { proposal: Proposal },
): Promise<string> {
  const [reviews, approvals, events] = await Promise.all([
    loadAllReviews(pool, record.id),
    loadApprovals(pool, record.id),
    listEvents(pool, record.id),
  ]);
  return drive.saveProposal({
    casesFolderId,
    caseId: record.id,
    html: renderProposal({ ...record, reviews, approvals, events }),
  });
}

/**
 * Records the director's decision. `quoteId` is the offer shown on the button, so an
 * approval can never apply to a different one.
 */
export async function decidePurchase(
  pool: Pool,
  caseId: string,
  person: Person,
  decision: { approve: true; quoteId: string } | { approve: false; reason: string },
): Promise<Outcome> {
  return withTransaction(pool, async (tx) => {
    if (!(await isWaitingFor(tx, caseId, "DIRECTOR_REVIEW", "director"))) return "closed";
    const { rows } = await tx.query<{ proposal: Proposal }>("SELECT proposal FROM cases WHERE id = $1", [caseId]);
    const offer = rows[0]!.proposal.recommendation!;
    if (decision.approve && decision.quoteId !== offer.quote_id) return "closed";
    const reason = decision.approve ? null : decision.reason.trim();
    if (reason === "") return "incomplete";

    await tx.query(
      `INSERT INTO approvals (case_id, role, decision, quote_id, reason, slack_user_id, slack_user_name, snapshot)
       VALUES ($1, 'director', $2, $3, $4, $5, $6, $7)`,
      [caseId, decision.approve ? "APPROVED" : "REJECTED", offer.quote_id, reason, person.id, person.name, offer],
    );
    const actor = actorOf(person);
    await recordEvent(tx, caseId, actor, decision.approve ? "purchase.approved" : "purchase.rejected", {
      name: person.name,
      supplier: offer.supplier,
      amount: offer.cost,
      currency: offer.currency,
      quote_id: offer.quote_id,
      file_sha256: offer.file_sha256,
      ...(reason ? { reason } : {}),
    });
    await transition(tx, caseId, decision.approve ? "APPROVED" : "REJECTED", actor);
    return "recorded";
  });
}

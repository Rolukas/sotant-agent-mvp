import { Decimal } from "decimal.js";
import type { Criteria } from "../config.ts";
import type { ExtractedQuote, ExtractedTerms, Requisition } from "../schemas.ts";

export type Verdict = "PASS" | "FAIL" | "NEEDS_INFO";
export type Department = "engineering" | "legal" | "accounting";

export interface Check {
  rule: string;
  verdict: Verdict;
  reason: string;
  evidence: { text: string; page: number | null } | null;
}
export interface Review {
  verdict: Verdict;
  checks: Check[];
}
export interface Evaluation {
  reviews: Record<Department, Review>;
  /** Quantity × price + shipping, before tax, in the base currency. Null if a value is missing. */
  cost: Decimal | null;
}

/** The message is safe to show to people. */
export class MissingRateError extends Error {
  override name = "MissingRateError";
  readonly currency: string;
  constructor(currency: string) {
    super(`No exchange rate configured for ${currency}`);
    this.currency = currency;
  }
}

/** Claude returns amounts as text. Anything that is not a plain number counts as missing. */
const amount = (text: string | null) =>
  text !== null && /^\d+(\.\d+)?$/.test(text.trim()) ? new Decimal(text.trim()) : null;

const isDate = (text: string | null): text is string =>
  text !== null && /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text));

const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

export function toBase(value: Decimal, currency: string, criteria: Criteria): Decimal {
  if (currency === criteria.base_currency) return value;
  const rate = criteria.exchange_rates.to_base[currency];
  if (!rate) throw new MissingRateError(currency);
  return value.times(rate);
}

/** `today` is YYYY-MM-DD, so plain text comparison orders dates correctly. */
export function evaluateQuote(
  quote: ExtractedQuote,
  terms: ExtractedTerms,
  requisition: Requisition,
  criteria: Criteria,
  today: string,
): Evaluation {
  const { rules, base_currency: base } = criteria;
  const evidenceOf = (field: ExtractedQuote["evidence"][number]["field"]) => {
    const found = quote.evidence.find((e) => e.field === field);
    return found ? { text: found.text, page: found.page } : null;
  };
  const check = (
    rule: string,
    verdict: Verdict,
    reason: string,
    evidence: Check["evidence"] = null,
  ): Check => ({ rule, verdict, reason, evidence });

  // Engineering
  const mandatory = requisition.specifications
    .map((spec, i) => ({ ...spec, match: quote.specs.find((s) => s.number === i + 1) }))
    .filter((spec) => spec.mandatory);
  const notMet = mandatory.filter((s) => s.match?.result === "DOES_NOT_MEET");
  const notStated = mandatory.filter((s) => !s.match || s.match.result === "NOT_STATED");
  const list = (specs: typeof mandatory) => specs.map((s) => s.text).join("; ");
  const specifications =
    notMet.length > 0
      ? check(
          "Specifications",
          "FAIL",
          `Not met: ${notMet.map((s) => `${s.text} (offered: ${s.match?.offered ?? "not stated"})`).join("; ")}`,
        )
      : notStated.length > 0
        ? check("Specifications", "NEEDS_INFO", `Not stated: ${list(notStated)}`)
        : check("Specifications", "PASS", `All ${mandatory.length} mandatory specifications are met`);

  const offered = amount(quote.quantity);
  const quantity = !offered
    ? check("Quantity", "NEEDS_INFO", "The quote does not state the quantity")
    : check(
        "Quantity",
        offered.gte(requisition.quantity) ? "PASS" : "FAIL",
        `Offers ${offered} of ${requisition.quantity} ${requisition.unit}`,
        evidenceOf("quantity"),
      );

  const days = quote.delivery_days;
  const arrival = days === null || days < 0 ? null : addDays(today, days);
  const delivery = !arrival
    ? check("Delivery", "NEEDS_INFO", "The quote does not state the delivery time")
    : check(
        "Delivery",
        arrival <= requisition.required_date ? "PASS" : "FAIL",
        `${days} days: arrives ${arrival}, required by ${requisition.required_date}`,
        evidenceOf("delivery_days"),
      );

  // Legal
  const months = quote.warranty_months;
  const warranty =
    months === null
      ? check("Warranty", "NEEDS_INFO", "The quote does not state the warranty")
      : check(
          "Warranty",
          months >= rules.min_warranty_months ? "PASS" : "FAIL",
          `${months} months (minimum ${rules.min_warranty_months})`,
          evidenceOf("warranty_months"),
        );

  const validity = !isDate(quote.valid_until)
    ? check("Validity", "NEEDS_INFO", "The quote does not state until when it is valid")
    : check(
        "Validity",
        quote.valid_until >= today ? "PASS" : "FAIL",
        `Valid until ${quote.valid_until}`,
        evidenceOf("valid_until"),
      );

  const clauses = rules.unacceptable_clauses.map((text, i) => ({
    text,
    answer: terms.clauses.find((c) => c.number === i + 1),
  }));
  const present = clauses.filter((c) => c.answer?.present);
  const firstText = present[0]?.answer?.text;
  const conditions =
    present.length > 0
      ? check(
          "Terms",
          "FAIL",
          `Unacceptable: ${present.map((c) => c.text).join("; ")}`,
          firstText ? { text: firstText, page: present[0]!.answer!.page } : null,
        )
      : clauses.some((c) => !c.answer)
        ? check("Terms", "NEEDS_INFO", "Some clauses could not be checked")
        : check("Terms", "PASS", "No unacceptable clauses");

  // Accounting
  const price = amount(quote.unit_price);
  const shipping = amount(quote.shipping);
  const tax = amount(quote.tax);
  const total = amount(quote.total);
  const currency = /^[A-Z]{3}$/.test(quote.currency ?? "") ? quote.currency! : null;
  const beforeTax = offered && price && shipping ? offered.times(price).plus(shipping) : null;
  const cost = beforeTax && currency ? toBase(beforeTax, currency, criteria) : null;
  const missing = (values: Record<string, unknown>) =>
    Object.keys(values).filter((name) => values[name] === null).join(", ");

  let arithmetic: Check;
  if (!beforeTax || !tax || !total) {
    const names = missing({ quantity: offered, "unit price": price, shipping, tax, total });
    arithmetic = check("Arithmetic", "NEEDS_INFO", `Not stated: ${names}`);
  } else {
    const sum = beforeTax.plus(tax);
    const allowed = total.times(rules.total_tolerance_percent).div(100);
    arithmetic = check(
      "Arithmetic",
      sum.minus(total).abs().lte(allowed) ? "PASS" : "FAIL",
      `Adds up to ${sum.toFixed(2)}; the quote says ${total.toFixed(2)}`,
      evidenceOf("total"),
    );
  }

  let budget: Check;
  if (requisition.budget === null || requisition.currency === null) {
    budget = check("Budget", "PASS", "The requisition has no budget");
  } else if (!cost) {
    const names = missing({ quantity: offered, "unit price": price, shipping, currency });
    budget = check("Budget", "NEEDS_INFO", `Not stated: ${names}`);
  } else {
    const limit = toBase(new Decimal(requisition.budget), requisition.currency, criteria);
    budget = check(
      "Budget",
      cost.lte(limit) ? "PASS" : "FAIL",
      `${cost.toFixed(2)} ${base} before tax, budget ${limit.toFixed(2)} ${base}`,
    );
  }

  const advance =
    terms.advance_percent === null
      ? check("Advance payment", "NEEDS_INFO", "The quote does not settle the advance payment")
      : check(
          "Advance payment",
          terms.advance_percent <= rules.max_advance_percent ? "PASS" : "FAIL",
          `${terms.advance_percent}% (maximum ${rules.max_advance_percent}%)`,
          terms.advance_text ? { text: terms.advance_text, page: null } : null,
        );

  return {
    cost,
    reviews: {
      engineering: summarize([specifications, quantity, delivery]),
      legal: summarize([warranty, validity, conditions]),
      accounting: summarize([arithmetic, budget, advance]),
    },
  };
}

function summarize(checks: Check[]): Review {
  const has = (verdict: Verdict) => checks.some((c) => c.verdict === verdict);
  return { checks, verdict: has("FAIL") ? "FAIL" : has("NEEDS_INFO") ? "NEEDS_INFO" : "PASS" };
}

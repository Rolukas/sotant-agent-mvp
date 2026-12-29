import { Decimal } from "decimal.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT, listEvents } from "../src/audit.ts";
import { loadCriteria, type Criteria } from "../src/config.ts";
import { migrate, withTransaction, type Pool } from "../src/db.ts";
import type { DocumentReader } from "../src/integrations/claude.ts";
import type { ExtractedQuote, ExtractedTerms, Requisition } from "../src/schemas.ts";
import { createCase, retryCase } from "../src/services/cases.ts";
import { evaluateCases, type EvaluationDeps } from "../src/services/evaluation.ts";
import { evaluateQuote, MissingRateError } from "../src/services/rules.ts";
import { rankOffers, type Offer } from "../src/services/scoring.ts";
import { createTestPool } from "./database.ts";

const criteria = loadCriteria();
const TODAY = "2026-12-29";
const requisition: Requisition = {
  part: "Ball valve",
  category: "valves",
  quantity: "4",
  unit: "pieces",
  specifications: [
    { text: "DN50", mandatory: true },
    { text: "Lockable handle", mandatory: false },
  ],
  required_date: "2999-01-29",
  budget: "5000",
  currency: "USD",
  requester_name: "Elena Torres",
  requester_email: "elena@example.com",
};
const goodQuote: ExtractedQuote = {
  currency: "USD",
  quantity: "4",
  unit_price: "240.00",
  shipping: "40.00",
  tax: "160.00",
  total: "1160.00",
  delivery_days: 10,
  warranty_months: 12,
  warranty_terms: "12 months",
  payment_terms: "Net 30",
  credit_days: 30,
  penalties_or_exclusions: [],
  valid_until: "2999-02-28",
  specs: [
    { number: 1, offered: "DN50", result: "MEETS" },
    { number: 2, offered: "standard", result: "DOES_NOT_MEET" },
  ],
  evidence: [{ field: "warranty_months", text: "Warranty: 12 months", page: 1 }],
};
const goodTerms: ExtractedTerms = {
  clauses: [1, 2].map((number) => ({ number, present: false, text: null, page: null })),
  advance_percent: 0,
  advance_text: "No advance payment",
};

describe("department rules", () => {
  const evaluate = (
    quote: Partial<ExtractedQuote> = {},
    terms: Partial<ExtractedTerms> = {},
    changes: Partial<Requisition> = {},
    rules: Criteria = criteria,
  ) =>
    evaluateQuote(
      { ...goodQuote, ...quote },
      { ...goodTerms, ...terms },
      { ...requisition, ...changes },
      rules,
      TODAY,
    );
  const verdicts = (...args: Parameters<typeof evaluate>) => {
    const { engineering, legal, accounting } = evaluate(...args).reviews;
    return [engineering.verdict, legal.verdict, accounting.verdict];
  };

  it("passes a good quote; an unmet desirable specification does not matter", () => {
    expect(verdicts()).toEqual(["PASS", "PASS", "PASS"]);
    expect(evaluate().cost?.toFixed(2)).toBe("1000.00");
    expect(evaluate().reviews.legal.checks[0]).toMatchObject({
      reason: "12 months (minimum 12)",
      evidence: { text: "Warranty: 12 months", page: 1 },
    });
  });

  it.each<[string, Partial<ExtractedQuote>, number]>([
    ["a mandatory specification is not met", { specs: [{ number: 1, offered: "DN40", result: "DOES_NOT_MEET" }] }, 0],
    ["the quantity is short", { quantity: "3", total: "920.00" }, 0],
    ["the warranty is short", { warranty_months: 11 }, 1],
    ["the quote has expired", { valid_until: "2026-12-28" }, 1],
    ["the total does not add up", { total: "1200.00" }, 2],
    ["the price is over budget", { unit_price: "1240.01", total: "5160.04" }, 2],
  ])("fails when %s", (_name, quote, department) => {
    const expected = ["PASS", "PASS", "PASS"];
    expected[department] = "FAIL";
    expect(verdicts(quote)).toEqual(expected);
  });

  it("fails a late delivery, and accepts the exact day", () => {
    expect(verdicts({}, {}, { required_date: "2027-01-07" })[0]).toBe("FAIL");
    expect(verdicts({}, {}, { required_date: "2027-01-08" })[0]).toBe("PASS");
  });

  it("fails on terms: unacceptable clause or advance above the limit", () => {
    const clauses = [{ number: 1, present: true, text: "No liability at all", page: 2 }, goodTerms.clauses[1]!];
    expect(verdicts({}, { clauses })[1]).toBe("FAIL");
    expect(verdicts({}, { advance_percent: 50 })[2]).toBe("PASS");
    expect(verdicts({}, { advance_percent: 51 })[2]).toBe("FAIL");
  });

  it("allows a total within the 1% tolerance", () => {
    expect(verdicts({ total: "1168.00" })[2]).toBe("PASS");
  });

  it("asks a person about anything missing, unreadable or unchecked", () => {
    const missing = { specs: [], quantity: null, delivery_days: null, warranty_months: null, valid_until: "soon" };
    expect(verdicts({ ...missing, unit_price: "$240" })).toEqual(["NEEDS_INFO", "NEEDS_INFO", "NEEDS_INFO"]);
    expect(evaluate({ shipping: null }).cost).toBeNull();
    expect(verdicts({}, { clauses: [], advance_percent: null })).toEqual(["PASS", "NEEDS_INFO", "NEEDS_INFO"]);
  });

  it("reports a failure even if something else is missing", () => {
    expect(verdicts({ warranty_months: 6, valid_until: null })[1]).toBe("FAIL");
  });

  it("converts currencies, and refuses to compare without a rate", () => {
    expect(() => evaluate({ currency: "EUR" })).toThrow(MissingRateError);
    const rates = { as_of: TODAY, to_base: { USD: "1", EUR: "1.1" } };
    const converted = evaluate({ currency: "EUR" }, {}, {}, { ...criteria, exchange_rates: rates });
    expect(converted.cost?.toFixed(2)).toBe("1100.00");
  });
});

describe("scoring", () => {
  const offer = (id: string, cost: number, days: number | null, warranty: number | null, credit: number | null): Offer => ({
    id,
    cost: new Decimal(cost),
    deliveryDays: days,
    warrantyMonths: warranty,
    creditDays: credit,
  });
  const scores = (...offers: Offer[]) =>
    rankOffers(offers, criteria.weights).map((o) => [o.id, o.score.toNumber()]);

  it("matches the example in the spec", () => {
    expect(scores(offer("B", 900, 20, 12, 0), offer("A", 1000, 10, 12, 30))).toEqual([["A", 95], ["B", 77.5]]);
  });
  it("breaks ties by cost, then by delivery", () => {
    const cheap = offer("cheap", 100, 20, 0, 0);
    const fast = offer("fast", 100 / 0.75, 10, 0, 0);
    expect(scores(fast, cheap)).toEqual([["cheap", 62.5], ["fast", 62.5]]);
  });
  it("handles zeros, missing values and an empty list", () => {
    expect(scores()).toEqual([]);
    expect(scores(offer("only", 100, 0, 0, null))).toEqual([["only", 75]]);
    expect(scores(offer("x", 100, null, null, null))).toEqual([["x", 50]]);
  });
});

describe("evaluating a case", () => {
  let pool: Pool;
  let deps: EvaluationDeps;
  let current: Criteria;
  let counter = 0;
  const trace = { model: "test", prompt_version: "test", input_tokens: 1, output_tokens: 1 };
  const readQuote = vi.fn<DocumentReader["readQuote"]>();

  /** A case ready to evaluate, with one quote file per name; "A,A" is a correction by A. */
  async function newCase(...suppliers: string[]) {
    return withTransaction(pool, async (tx) => {
      const id = (await createCase(tx, `eval-${++counter}`, criteria))!;
      await tx.query("UPDATE cases SET status = 'EVALUATING', requisition = $2 WHERE id = $1", [id, requisition]);
      for (const [i, name] of suppliers.entries()) {
        const { rows } = await tx.query(
          `INSERT INTO rfqs (case_id, supplier_name, supplier_email, source, status)
           VALUES ($1, $2, $2, 'approved_list', 'ANSWERED')
           ON CONFLICT (case_id, supplier_email) DO UPDATE SET status = 'ANSWERED' RETURNING id`,
          [id, name],
        );
        await tx.query(
          `INSERT INTO quotes (rfq_id, version, drive_file_id, file_sha256) VALUES ($1, $2, $3, '')`,
          [rows[0].id, i + 1, `${name}-${i + 1}`],
        );
      }
      return id;
    });
  }
  const status = async (id: string) =>
    (await pool.query("SELECT status FROM cases WHERE id = $1", [id])).rows[0].status;
  const reviews = async (id: string) =>
    (await pool.query(
      `SELECT q.drive_file_id AS file, department, agent_verdict, agent_checks, final_verdict, normalized_total
       FROM reviews v JOIN quotes q ON q.id = v.quote_id JOIN rfqs r ON r.id = q.rfq_id
       WHERE case_id = $1 ORDER BY v.id`,
      [id],
    )).rows;
  const reason = async (id: string) =>
    (await listEvents(pool, id)).findLast((e) => e.action === "error.raised")?.details.reason;

  beforeAll(async () => {
    pool = await createTestPool();
    await migrate(pool);
  });
  afterAll(() => pool.end());
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    current = criteria;
    readQuote.mockReset().mockResolvedValue({ data: goodQuote, trace });
    deps = {
      pool,
      drive: {
        listFiles: vi.fn(),
        readAsPdf: async (id) => Buffer.from(id),
        readSheetAsCsv: vi.fn(),
        saveQuote: vi.fn(),
        saveProposal: vi.fn(),
      },
      reader: { readRequisition: vi.fn(), readQuote, readTerms: async () => ({ data: goodTerms, trace }) },
      loadCriteria: () => current,
    };
  });

  it("suggests three reviews per supplier, using only the latest version", async () => {
    const id = await newCase("A", "A", "B");
    await evaluateCases(deps);
    expect(await status(id)).toBe("DEPT_REVIEW");
    const saved = await reviews(id);
    expect(saved).toHaveLength(6);
    expect(new Set(saved.map((r) => r.file))).toEqual(new Set(["A-2", "B-3"]));
    expect(saved[0]).toMatchObject({ agent_verdict: "PASS", final_verdict: null, normalized_total: "1000.00" });
    expect(saved[0].agent_checks[0].rule).toBe("Specifications");
    expect((await listEvents(pool, id)).filter((e) => e.action === "review.suggested")).toHaveLength(6);
  });

  it("keeps the good results when one quote fails, and only repeats the failed one", async () => {
    const id = await newCase("A", "B");
    readQuote.mockImplementation(async (pdf) => {
      if (pdf.toString().startsWith("B")) throw new Error("secret detail");
      return { data: goodQuote, trace };
    });
    await evaluateCases(deps);
    expect(await status(id)).toBe("NEEDS_ATTENTION");
    expect(await reason(id)).toBe("Quotes not evaluated. B: could not be read; see the logs");

    readQuote.mockReset().mockResolvedValue({ data: goodQuote, trace });
    await withTransaction(pool, (tx) => retryCase(tx, id, AGENT, 60));
    await evaluateCases(deps);
    expect(readQuote).toHaveBeenCalledTimes(1);
    expect(await status(id)).toBe("DEPT_REVIEW");
    expect(await reviews(id)).toHaveLength(6);
  });

  it("continues once a missing exchange rate is added", async () => {
    const id = await newCase("A");
    readQuote.mockResolvedValue({ data: { ...goodQuote, currency: "EUR" }, trace });
    await evaluateCases(deps);
    expect(await reason(id)).toContain("No exchange rate configured for EUR");
    current = { ...criteria, exchange_rates: { as_of: TODAY, to_base: { USD: "1", EUR: "1.1" } } };
    await withTransaction(pool, (tx) => retryCase(tx, id, AGENT, 60));
    await evaluateCases(deps);
    expect((await reviews(id))[0].normalized_total).toBe("1100.00");
  });
});

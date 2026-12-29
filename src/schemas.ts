import { z } from "zod";

export const ExtractedRequisition = z.object({
  part: z.string().nullable(),
  category: z.string().nullable(),
  quantity: z.string().nullable(), // decimals as text
  unit: z.string().nullable(),
  specifications: z.array(z.object({ text: z.string(), mandatory: z.boolean() })),
  required_date: z.string().nullable(), // YYYY-MM-DD
  budget: z.string().nullable(), // decimals as text
  currency: z.string().nullable(), // ISO 4217
  requester_name: z.string().nullable(),
  requester_email: z.string().nullable(),
});
export type ExtractedRequisition = z.infer<typeof ExtractedRequisition>;

const Amount = z.string().regex(/^\d+(\.\d+)?$/).refine((v) => Number(v) > 0);

/** A requisition that is complete enough to ask for quotes. */
const Requisition = z.object({
  part: z.string().trim().min(1),
  category: z.string().trim().min(1),
  quantity: Amount,
  unit: z.string().trim().min(1),
  specifications: z.array(z.object({ text: z.string().trim().min(1), mandatory: z.boolean() })).min(1),
  required_date: z.iso.date(),
  budget: Amount.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  requester_name: z.string().trim().min(1),
  requester_email: z.email(),
});
export type Requisition = z.infer<typeof Requisition>;

export type RequisitionCheck =
  | { ok: true; requisition: Requisition }
  | { ok: false; problems: string[] };

/** `today` is YYYY-MM-DD, so plain text comparison orders dates correctly. */
export function checkRequisition(extracted: ExtractedRequisition, today: string): RequisitionCheck {
  const result = Requisition.safeParse(extracted);
  const problems = new Set<string>();
  for (const issue of result.error?.issues ?? []) {
    const field = String(issue.path[0]) as keyof ExtractedRequisition;
    const value = extracted[field];
    const missing = value === null || value === "" || (Array.isArray(value) && value.length === 0);
    problems.add(`${field.replaceAll("_", " ")} is ${missing ? "missing" : "not valid"}`);
  }
  if (extracted.budget !== null && extracted.currency === null) problems.add("currency is missing");
  if (result.success && result.data.required_date < today) {
    problems.add("required date has already passed");
  }
  if (!result.success || problems.size > 0) return { ok: false, problems: [...problems] };
  return { ok: true, requisition: result.data };
}

const QUOTE_FIELDS = [
  "currency",
  "quantity",
  "unit_price",
  "shipping",
  "tax",
  "total",
  "delivery_days",
  "warranty_months",
  "payment_terms",
  "credit_days",
  "valid_until",
] as const;

export const ExtractedQuote = z.object({
  currency: z.string().nullable(), // ISO 4217
  quantity: z.string().nullable(), // decimals as text
  unit_price: z.string().nullable(),
  shipping: z.string().nullable(),
  tax: z.string().nullable(),
  total: z.string().nullable(),
  delivery_days: z.number().int().nullable(),
  warranty_months: z.number().int().nullable(),
  warranty_terms: z.string().nullable(),
  payment_terms: z.string().nullable(),
  credit_days: z.number().int().nullable(),
  penalties_or_exclusions: z.array(z.string()),
  valid_until: z.string().nullable(), // YYYY-MM-DD
  specs: z.array(
    z.object({
      number: z.number().int(), // position in the requisition, from 1
      offered: z.string().nullable(),
      result: z.enum(["MEETS", "DOES_NOT_MEET", "NOT_STATED"]),
    }),
  ),
  evidence: z.array(
    z.object({
      field: z.enum(QUOTE_FIELDS),
      text: z.string(), // short excerpt from the document
      page: z.number().int().nullable(),
    }),
  ),
});
export type ExtractedQuote = z.infer<typeof ExtractedQuote>;

export const ExtractedTerms = z.object({
  clauses: z.array(
    z.object({
      number: z.number().int(), // position in the list of unacceptable clauses, from 1
      present: z.boolean(),
      text: z.string().nullable(),
      page: z.number().int().nullable(),
    }),
  ),
  advance_percent: z.number().nullable(),
  advance_text: z.string().nullable(),
});
export type ExtractedTerms = z.infer<typeof ExtractedTerms>;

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

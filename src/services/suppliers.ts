import { parse } from "csv-parse/sync";
import { z } from "zod";

export interface Supplier {
  name: string;
  email: string;
  categories: string[];
}

/** Ignores case, accents and extra spaces. */
const normalize = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, " ").toLowerCase();

const COLUMNS = ["name", "email", "categories", "active"];
const Email = z.email();

/** The message is safe to show to people. */
export class SupplierListError extends Error {
  override name = "SupplierListError";
}

/** Returns the active suppliers, in the order of the sheet. */
export function parseSuppliers(csv: string): Supplier[] {
  const rows: Record<string, string>[] = parse(csv, {
    bom: true,
    trim: true,
    skip_empty_lines: true,
    relax_column_count: true,
    columns: (header: string[]) => {
      const names = header.map(normalize);
      const missing = COLUMNS.filter((column) => !names.includes(column));
      if (missing.length > 0) {
        throw new SupplierListError(`The suppliers sheet has no column: ${missing.join(", ")}`);
      }
      return names;
    },
  });

  const suppliers = new Map<string, Supplier>();
  for (const row of rows) {
    if (!["yes", "si", "true"].includes(normalize(row.active ?? ""))) continue;
    const email = (row.email ?? "").toLowerCase();
    // Skipping a mistyped supplier silently would hide why they were never contacted.
    if (!row.name || !Email.safeParse(email).success) {
      throw new SupplierListError(
        `The suppliers sheet has an active row with no name or a wrong email: "${row.name || row.email}"`,
      );
    }
    if (suppliers.has(email)) continue;
    const categories = (row.categories ?? "").split(";").map(normalize).filter(Boolean);
    suppliers.set(email, { name: row.name, email, categories });
  }
  return [...suppliers.values()];
}

export const selectSuppliers = (suppliers: Supplier[], category: string, max: number): Supplier[] =>
  suppliers.filter((s) => s.categories.includes(normalize(category))).slice(0, max);

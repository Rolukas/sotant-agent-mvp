import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

// Empty values in .env count as missing.
const optional = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const Env = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  ADMIN_TOKEN: optional,
  POLL_INTERVAL_SECONDS: z.coerce.number().positive().default(30),
  QUOTE_DEADLINE_MINUTES: z.coerce.number().positive().default(4320),
  CLAUDE_MODEL: z.string().min(1).default("claude-opus-5-6"),
});

/** What the background loop needs. Without all of it, only the API runs. */
const WorkerEnv = z.object({
  ANTHROPIC_API_KEY: z.string().min(1),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REFRESH_TOKEN: z.string().min(1),
  DRIVE_REQUISITIONS_FOLDER_ID: z.string().min(1),
  DRIVE_CASES_FOLDER_ID: z.string().min(1),
  DRIVE_SUPPLIERS_FILE_ID: z.string().min(1),
  // Required, so forgetting it can never mean "email anyone". Use * to allow any address.
  EMAIL_ALLOWLIST: z
    .string()
    .transform((list) => list.split(",").map((address) => address.trim()).filter(Boolean))
    .refine((list) => list.length > 0),
  SLACK_BOT_TOKEN: z.string().min(1),
  SLACK_SIGNING_SECRET: z.string().min(1),
  SLACK_CHANNEL_ID: z.string().min(1),
});
export type WorkerEnv = z.infer<typeof WorkerEnv>;

export function loadWorkerEnv(
  source: NodeJS.ProcessEnv = process.env,
): { env: WorkerEnv; missing?: never } | { env?: never; missing: string[] } {
  const result = WorkerEnv.safeParse(source);
  if (result.success) return { env: result.data };
  return { missing: result.error.issues.map((issue) => String(issue.path[0])) };
}

const Percent = z.number().min(0).max(100);

const Criteria = z.object({
  version: z.number().int(),
  base_currency: z.string().length(3),
  exchange_rates: z.object({
    as_of: z.string().nullable(),
    to_base: z.record(z.string(), z.string().regex(/^\d+(\.\d+)?$/)),
  }),
  rules: z.object({
    min_warranty_months: z.number().int().nonnegative(),
    max_advance_percent: Percent,
    total_tolerance_percent: Percent,
    unacceptable_clauses: z.array(z.string()),
  }),
  weights: z
    .object({ cost: Percent, delivery: Percent, warranty: Percent, credit: Percent })
    .refine((w) => w.cost + w.delivery + w.warranty + w.credit === 100, "weights must add up to 100"),
  suppliers: z.object({
    max_contacted: z.number().int().positive(),
    min_recommended_quotes: z.number().int().positive(),
  }),
});
export type Criteria = z.infer<typeof Criteria>;

const SlackIds = z.array(z.string().min(1));
const Roles = z.object({
  engineering: SlackIds,
  legal: SlackIds,
  accounting: SlackIds,
  director: SlackIds,
});
export type Roles = z.infer<typeof Roles>;

const readYaml = (name: string): unknown =>
  parse(readFileSync(new URL(`../config/${name}`, import.meta.url), "utf8"));

export function loadEnv(source: NodeJS.ProcessEnv = process.env) {
  const result = Env.safeParse(source);
  if (result.success) return result.data;
  // Names only: a value could be a secret.
  const names = result.error.issues.map((issue) => String(issue.path[0]));
  throw new Error(`Missing or invalid settings: ${names.join(", ")}`);
}
export const loadCriteria = (): Criteria => Criteria.parse(readYaml("criteria.yaml"));
export const loadRoles = (): Roles => Roles.parse(readYaml("roles.yaml"));

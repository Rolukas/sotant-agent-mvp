import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { listEvents } from "./audit.ts";
import { withTransaction, type Pool } from "./db.ts";
import { logError } from "./log.ts";
import { retryCase } from "./services/cases.ts";
import { closeCollection } from "./services/quotes.ts";
import { CaseNotFoundError, InvalidTransitionError } from "./stateMachine.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** With no token configured, admin routes stay closed. */
function requireAdmin(token: string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    const given = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (token && given && timingSafeEqual(sha256(given), sha256(token))) return next();
    res.status(401).json({ error: "unauthorized" });
  };
}

export interface AppOptions {
  pool: Pool;
  adminToken?: string | undefined;
  deadlineMinutes: number;
  /** Receives Slack's buttons and forms. Checks their signature itself. */
  slackRouter?: RequestHandler | undefined;
}

/** Admin routes have one shared token, so the log cannot tell who used it. */
const ADMIN = { type: "human", id: "admin-token" } as const;

export function createApp({ pool, adminToken, deadlineMinutes, slackRouter }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  if (slackRouter) app.use(slackRouter);

  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", database: "ok" });
    } catch (error) {
      logError("Health check failed", error);
      res.status(503).json({ status: "error", database: "unreachable" });
    }
  });

  app.get("/cases/:id/audit", requireAdmin(adminToken), async (req, res) => {
    const caseId = String(req.params.id);
    const events = await listEvents(pool, caseId);
    // Every case starts with a case.created event, so no events means no case.
    if (events.length === 0) return void res.status(404).json({ error: "case not found" });
    res.json({ case_id: caseId, events });
  });

  app.post("/admin/cases/:id/retry", requireAdmin(adminToken), async (req, res) => {
    const caseId = String(req.params.id);
    const status = await withTransaction(pool, (tx) => retryCase(tx, caseId, ADMIN, deadlineMinutes));
    res.json({ case_id: caseId, status });
  });

  app.post("/admin/cases/:id/close-collection", requireAdmin(adminToken), async (req, res) => {
    const caseId = String(req.params.id);
    const closed = await withTransaction(pool, (tx) => closeCollection(tx, caseId, ADMIN));
    if (!closed) return void res.status(409).json({ error: "this case has no quotes yet" });
    res.json({ case_id: caseId, status: "EVALUATING" });
  });

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof CaseNotFoundError) {
      return void res.status(404).json({ error: "case not found" });
    }
    if (error instanceof InvalidTransitionError) {
      return void res.status(409).json({ error: error.message });
    }
    logError("Request failed", error);
    res.status(500).json({ error: "internal error" });
  });

  return app;
}

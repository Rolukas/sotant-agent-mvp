import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { listEvents } from "./audit.ts";
import { withTransaction, type Pool } from "./db.ts";
import { CaseNotFoundError, InvalidTransitionError, resumeCase } from "./stateMachine.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** With no token configured, admin routes stay closed. */
function requireAdmin(token: string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    const given = req.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (token && given && timingSafeEqual(sha256(given), sha256(token))) return next();
    res.status(401).json({ error: "unauthorized" });
  };
}

export function createApp({ pool, adminToken }: { pool: Pool; adminToken?: string | undefined }) {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", database: "ok" });
    } catch (error) {
      console.error("Health check failed:", error);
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
    const actor = { type: "human", id: "admin-token" } as const;
    const status = await withTransaction(pool, (tx) => resumeCase(tx, caseId, actor));
    res.json({ case_id: caseId, status });
  });

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    if (error instanceof CaseNotFoundError) {
      return void res.status(404).json({ error: "case not found" });
    }
    if (error instanceof InvalidTransitionError) {
      return void res.status(409).json({ error: error.message });
    }
    console.error("Request failed:", error);
    res.status(500).json({ error: "internal error" });
  });

  return app;
}

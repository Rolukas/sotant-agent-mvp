import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { AGENT, listEvents, type Actor } from "../src/audit.ts";
import { loadCriteria, loadEnv, loadRoles } from "../src/config.ts";
import { createPool, migrate, withTransaction, type Pool } from "../src/db.ts";
import { createCase } from "../src/services/cases.ts";
import {
  canTransition,
  flagCase,
  InvalidTransitionError,
  resumeCase,
  transition,
  type CaseStatus,
} from "../src/stateMachine.ts";
import { createTestPool } from "./database.ts";

const director: Actor = { type: "human", id: "U_DIRECTOR" };
const criteria = loadCriteria();
let pool: Pool;
let files = 0;

const newCase = async () =>
  (await withTransaction(pool, (tx) => createCase(tx, `file-${++files}`, criteria)))!;
const move = (id: string, to: CaseStatus, actor = AGENT) =>
  withTransaction(pool, (tx) => transition(tx, id, to, actor));
const read = async (id: string) =>
  (await pool.query("SELECT * FROM cases WHERE id = $1", [id])).rows[0];

beforeAll(async () => {
  pool = await createTestPool();
  // Two services starting at once must not clash.
  const runs = await Promise.all([migrate(pool), migrate(pool)]);
  expect(runs.flat()).toEqual(["001_init.sql", "002_approvals.sql"]);
});
afterAll(() => pool.end());

describe("config", () => {
  it("names the invalid settings without showing their values", () => {
    expect(() => loadEnv({ PORT: "secret" })).toThrow("Missing or invalid settings: PORT, DATABASE_URL");
  });
  it("ships valid criteria and roles", () => {
    expect(criteria.weights).toEqual({ cost: 50, delivery: 25, warranty: 15, credit: 10 });
    expect(Object.keys(loadRoles())).toEqual(["engineering", "legal", "accounting", "director"]);
  });
});

describe("cases", () => {
  it("creates one case per Drive file, even in parallel", async () => {
    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        withTransaction(pool, (tx) => createCase(tx, "same-file", criteria)),
      ),
    );
    const created = attempts.filter((id) => id !== null);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatch(/^GMT-\d{4}-\d{4}$/);
    expect(await listEvents(pool, created[0]!)).toHaveLength(1);
  });

  it("stores a copy of the criteria", async () => {
    expect((await read(await newCase())).criteria).toEqual(criteria);
  });
});

describe("state machine", () => {
  it("runs a case to approval and records who moved it", async () => {
    const id = await newCase();
    for (const s of ["COLLECTING", "EVALUATING", "DEPT_REVIEW", "DIRECTOR_REVIEW"] as const) {
      await move(id, s);
    }
    expect((await read(id)).closed_at).toBeNull();
    await move(id, "APPROVED", director);

    expect(await read(id)).toMatchObject({ status: "APPROVED", closed_at: expect.any(Date) });
    const events = await listEvents(pool, id);
    expect(events).toHaveLength(6);
    expect(events.at(-1)).toMatchObject({
      actor_type: "human",
      actor_id: "U_DIRECTOR",
      action: "state.changed",
      details: { from: "DIRECTOR_REVIEW", to: "APPROVED" },
    });
  });

  it("rejects skipping the reviews and leaves no trace of the attempt", async () => {
    const id = await newCase();
    await expect(move(id, "APPROVED", director)).rejects.toThrow(InvalidTransitionError);
    expect((await read(id)).status).toBe("NEW");
    expect(await listEvents(pool, id)).toHaveLength(1);
  });

  it("does not reopen or flag a closed case", () => {
    for (const from of ["APPROVED", "REJECTED", "NO_VIABLE_OFFER"] as const) {
      expect(canTransition(from, "NEEDS_ATTENTION")).toBe(false);
      expect(canTransition(from, "NEW")).toBe(false);
    }
  });

  it("accepts only one of two simultaneous decisions", async () => {
    const id = await newCase();
    for (const s of ["COLLECTING", "EVALUATING", "DEPT_REVIEW", "DIRECTOR_REVIEW"] as const) {
      await move(id, s);
    }
    const results = await Promise.allSettled([
      move(id, "APPROVED", director),
      move(id, "REJECTED", director),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("flags a case and resumes it where it was", async () => {
    const id = await newCase();
    await move(id, "COLLECTING");
    await withTransaction(pool, (tx) => flagCase(tx, id, AGENT, "Unreadable PDF"));
    expect((await read(id)).status).toBe("NEEDS_ATTENTION");
    await expect(move(id, "APPROVED")).rejects.toThrow(InvalidTransitionError);

    await withTransaction(pool, (tx) => resumeCase(tx, id, director));
    expect((await read(id)).status).toBe("COLLECTING");
    await move(id, "EVALUATING");
  });

  it("undoes the state change if the transaction fails later", async () => {
    const id = await newCase();
    await expect(
      withTransaction(pool, async (tx) => {
        await transition(tx, id, "COLLECTING", AGENT);
        throw new Error("later step failed");
      }),
    ).rejects.toThrow("later step failed");
    expect((await read(id)).status).toBe("NEW");
    expect(await listEvents(pool, id)).toHaveLength(1);
  });
});

describe("audit log", () => {
  it("cannot be edited or deleted", async () => {
    await newCase();
    await expect(pool.query("UPDATE audit_events SET actor_id = 'x'")).rejects.toThrow("append-only");
    await expect(pool.query("DELETE FROM audit_events")).rejects.toThrow("append-only");
  });
});

describe("API", () => {
  let server: Server;
  let url: string;
  const get = (path: string, token?: string) =>
    fetch(url + path, token ? { headers: { authorization: `Bearer ${token}` } } : {});

  beforeAll(async () => {
    server = createApp({ pool, adminToken: "test-token", deadlineMinutes: 60 }).listen(0);
    await new Promise((r) => server.once("listening", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("reports health", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", database: "ok" });
  });

  it("returns the audit trail only with the token", async () => {
    const id = await newCase();
    expect((await get(`/cases/${id}/audit`)).status).toBe(401);
    expect((await get(`/cases/${id}/audit`, "wrong")).status).toBe(401);
    expect((await get("/cases/GMT-0000-0000/audit", "test-token")).status).toBe(404);
    const res = await get(`/cases/${id}/audit`, "test-token");
    expect((await res.json()).events[0].action).toBe("case.created");
  });

  it("keeps admin routes closed when no token is configured", async () => {
    const open = createApp({ pool, deadlineMinutes: 60 }).listen(0);
    await new Promise((r) => open.once("listening", r));
    const { port } = open.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/cases/x/audit`, {
      headers: { authorization: "Bearer undefined" },
    });
    open.close();
    expect(res.status).toBe(401);
  });

  it("reports 503 when the database is down", async () => {
    const down = createPool("postgres://x:x@127.0.0.1:1/x");
    const app = createApp({ pool: down, deadlineMinutes: 60 }).listen(0);
    await new Promise((r) => app.once("listening", r));
    const res = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/health`);
    app.close();
    await down.end();
    expect(res.status).toBe(503);
  });
});

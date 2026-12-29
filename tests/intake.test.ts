import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { listEvents } from "../src/audit.ts";
import { loadCriteria, loadWorkerEnv } from "../src/config.ts";
import { migrate, type Pool } from "../src/db.ts";
import { UnreadableFileError } from "../src/integrations/drive.ts";
import { checkRequisition, type ExtractedRequisition } from "../src/schemas.ts";
import { discoverRequisitions, prepareNewCases, type IntakeDeps } from "../src/services/intake.ts";
import { parseSuppliers, selectSuppliers } from "../src/services/suppliers.ts";
import { startWorker } from "../src/worker.ts";
import { createTestPool } from "./database.ts";

const complete: ExtractedRequisition = {
  part: "Ball valve",
  category: "Válvulas",
  quantity: "4",
  unit: "pieces",
  specifications: [{ text: "DN50", mandatory: true }],
  required_date: "2999-01-29",
  budget: "5000",
  currency: "USD",
  requester_name: "Elena Torres",
  requester_email: "elena@example.com",
};
const SHEET = [
  "name,email,categories,active",
  "A,a@example.com,valvulas,yes",
  "B,b@example.com,Pumps; Valvulas ,Sí",
  "Off,off@example.com,valvulas,no",
  "Pumps only,p@example.com,pumps,yes",
].join("\n");

describe("requisition check", () => {
  const check = (changes: Partial<ExtractedRequisition>) => {
    const result = checkRequisition({ ...complete, ...changes }, "2026-12-29");
    return result.ok ? [] : result.problems;
  };
  it("accepts a complete one, with or without a budget", () => {
    expect(check({})).toEqual([]);
    expect(check({ budget: null, currency: null })).toEqual([]);
  });
  it("names every problem", () => {
    expect(check({ part: null, specifications: [], quantity: "0", required_date: "2027-02-30" }))
      .toEqual([
        "part is missing",
        "quantity is not valid",
        "specifications is missing",
        "required date is not valid",
      ]);
    expect(check({ currency: null })).toEqual(["currency is missing"]);
    expect(check({ required_date: "2026-12-28" })).toEqual(["required date has already passed"]);
  });
});

describe("supplier list", () => {
  it("matches the category ignoring case and accents, in sheet order", () => {
    const names = (max: number) =>
      selectSuppliers(parseSuppliers(SHEET), "VÁLVULAS", max).map((s) => s.name);
    expect(names(5)).toEqual(["A", "B"]);
    expect(names(1)).toEqual(["A"]);
  });
  it("explains a broken sheet", () => {
    expect(() => parseSuppliers("name,email\nA,a@example.com")).toThrow("categories, active");
    expect(() => parseSuppliers("name,email,categories,active\nA,oops,x,yes")).toThrow('"A"');
  });
  it("lists a repeated email once", () => {
    expect(parseSuppliers(`${SHEET}\nA again,A@example.com,valvulas,yes`)).toHaveLength(3);
  });
});

describe("intake", () => {
  let pool: Pool;
  let deps: IntakeDeps;
  let fileIds: string[];
  let sheet: string;
  let extracted: ExtractedRequisition;
  const readRequisition = vi.fn();
  const readAsPdf = vi.fn();
  let run = 0;

  const pass = async () => {
    await discoverRequisitions(deps);
    await prepareNewCases(deps);
  };
  const caseOf = async (fileId: string) =>
    (await pool.query("SELECT * FROM cases WHERE drive_file_id = $1", [fileId])).rows[0];
  const rfqsOf = async (caseId: string) =>
    (await pool.query("SELECT * FROM rfqs WHERE case_id = $1 ORDER BY id", [caseId])).rows;
  const reasonOf = async (caseId: string) =>
    (await listEvents(pool, caseId)).findLast((e) => e.action === "error.raised")?.details.reason;

  beforeAll(async () => {
    pool = await createTestPool();
    await migrate(pool);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(() => pool.end());
  beforeEach(() => {
    fileIds = [`intake-${++run}`];
    sheet = SHEET;
    extracted = complete;
    readAsPdf.mockReset().mockImplementation(async () => Buffer.from("%PDF-"));
    readRequisition.mockReset().mockImplementation(async () => ({
      data: extracted,
      trace: { model: "test", prompt_version: "test", input_tokens: 1, output_tokens: 1 },
    }));
    deps = {
      pool,
      drive: {
        listFiles: async () => fileIds.map((id) => ({ id, name: id })),
        readAsPdf,
        readSheetAsCsv: async () => sheet,
        saveQuote: vi.fn(),
        saveProposal: vi.fn(),
      },
      reader: { readRequisition, readQuote: vi.fn(), readTerms: vi.fn() },
      requisitionsFolderId: "folder",
      suppliersFileId: "sheet",
      loadCriteria,
    };
  });

  it("creates one case with its suppliers, however many times it runs", async () => {
    await pass();
    await pass();
    const found = await caseOf(fileIds[0]!);
    expect(found).toMatchObject({ status: "NEW", requisition: { part: "Ball valve" } });
    expect(await rfqsOf(found.id)).toMatchObject([
      { supplier_name: "A", source: "approved_list", status: "PENDING" },
      { supplier_name: "B", source: "approved_list", status: "PENDING" },
    ]);
    expect(readRequisition).toHaveBeenCalledTimes(1);
    expect((await listEvents(pool, found.id)).map((e) => e.action)).toEqual([
      "case.created",
      "requisition.extracted",
    ]);
  });

  it("stops an incomplete requisition, then reads it again after a retry", async () => {
    extracted = { ...complete, quantity: null };
    await pass();
    const { id } = await caseOf(fileIds[0]!);
    expect((await caseOf(fileIds[0]!)).status).toBe("NEEDS_ATTENTION");
    expect(await rfqsOf(id)).toEqual([]);
    expect(await reasonOf(id)).toBe("Incomplete requisition: quantity is missing");

    const server = createApp({ pool, adminToken: "t", deadlineMinutes: 60 }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/admin/cases/${id}/retry`;
    const retry = (token: string) =>
      fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect((await retry("wrong")).status).toBe(401);
    expect((await retry("t")).status).toBe(200);
    expect((await retry("t")).status).toBe(409);
    server.close();

    extracted = complete;
    await pass();
    expect((await caseOf(fileIds[0]!)).status).toBe("NEW");
    expect(await rfqsOf(id)).toHaveLength(2);
  });

  it("asks for help when no supplier covers the category", async () => {
    extracted = { ...complete, category: "Compressors" };
    await pass();
    expect(await reasonOf((await caseOf(fileIds[0]!)).id)).toContain('"Compressors"');
  });

  it("keeps going when one file fails, without exposing internal errors", async () => {
    fileIds.push(`${fileIds[0]}-b`, `${fileIds[0]}-c`);
    readAsPdf
      .mockRejectedValueOnce(new Error("token ya29.secret rejected"))
      .mockRejectedValueOnce(new UnreadableFileError('"b.png" is not a PDF or a Google Doc'));
    await pass();
    const [a, b, c] = await Promise.all(fileIds.map(caseOf));
    expect([a.status, b.status, c.status]).toEqual(["NEEDS_ATTENTION", "NEEDS_ATTENTION", "NEW"]);
    expect(await reasonOf(a.id)).not.toContain("secret");
    expect(await reasonOf(b.id)).toContain("is not a PDF");
  });
});

describe("worker", () => {
  it("survives a failing task and finishes the current one when stopped", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let finished = 0;
    const worker = startWorker(
      [
        { name: "bad", run: async () => Promise.reject(new Error("x")) },
        { name: "good", run: async () => new Promise<void>((r) => setTimeout(() => (finished++, r()), 20)) },
      ],
      5,
    );
    await vi.waitFor(() => expect(finished).toBeGreaterThan(1));
    await worker.stop();
    const total = finished;
    await new Promise((r) => setTimeout(r, 60));
    expect(finished).toBe(total);
  });
  it("names the missing settings", () => {
    expect(loadWorkerEnv({ GOOGLE_CLIENT_ID: "x", ANTHROPIC_API_KEY: "" }).missing).toContain("ANTHROPIC_API_KEY");
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { AGENT, listEvents } from "../src/audit.ts";
import { loadCriteria, loadWorkerEnv } from "../src/config.ts";
import { migrate, withTransaction, type Pool } from "../src/db.ts";
import type { DriveStore } from "../src/integrations/drive.ts";
import {
  addressOf,
  EmailNotSentError,
  EmailRejectedError,
  restrictRecipients,
  withoutQuotedText,
  type IncomingEmail,
  type MailStore,
  type OutgoingEmail,
} from "../src/integrations/gmail.ts";
import type { Requisition } from "../src/schemas.ts";
import { createCase, retryCase } from "../src/services/cases.ts";
import { closeFinishedCollections, receiveQuotes, type QuoteDeps } from "../src/services/quotes.ts";
import { requestBody, requestSubject, sendRequests } from "../src/services/requests.ts";
import { createTestPool } from "./database.ts";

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
  budget: "98765",
  currency: "USD",
  requester_name: "Elena Torres",
  requester_email: "elena@example.com",
};
const PDF = Buffer.from("%PDF-1.7 quote");
const A = "shop+suppliera@example.com";
const B = "shop+supplierb@example.com";

let pool: Pool;
let sent: (OutgoingEmail & { threadId: string })[];
let inbox: IncomingEmail[];
let spam: Set<string>;
let deps: QuoteDeps & { deadlineMinutes: number };
const send = vi.fn<MailStore["send"]>();
const saveQuote = vi.fn<DriveStore["saveQuote"]>();
let counter = 0;

const row = async (caseId: string) =>
  (await pool.query("SELECT * FROM cases WHERE id = $1", [caseId])).rows[0];
const statuses = async (caseId: string) =>
  (await pool.query("SELECT status FROM rfqs WHERE case_id = $1 ORDER BY id", [caseId])).rows.map((r) => r.status);
const quotes = async (caseId: string) =>
  (await pool.query(
    "SELECT q.*, r.supplier_name FROM quotes q JOIN rfqs r ON r.id = q.rfq_id WHERE case_id = $1 ORDER BY q.id",
    [caseId],
  )).rows;
const reason = async (caseId: string) =>
  (await listEvents(pool, caseId)).findLast((e) => e.action === "error.raised")?.details.reason;
const retry = (caseId: string) => withTransaction(pool, (tx) => retryCase(tx, caseId, AGENT, 60));

async function newCase(emails = [A, B]): Promise<string> {
  return withTransaction(pool, async (tx) => {
    const id = (await createCase(tx, `email-${++counter}`, loadCriteria()))!;
    await tx.query("UPDATE cases SET requisition = $2 WHERE id = $1", [id, requisition]);
    for (const email of emails) {
      await tx.query(
        `INSERT INTO rfqs (case_id, supplier_name, supplier_email, source, status)
         VALUES ($1, $2, $2, 'approved_list', 'PENDING')`,
        [id, email],
      );
    }
    return id;
  });
}
const threadOf = (caseId: string, to: string) =>
  sent.find((e) => e.to === to && e.subject.includes(caseId))!.threadId;
function reply(changes: Partial<IncomingEmail>): IncomingEmail {
  const email: IncomingEmail = {
    id: `msg-${++counter}`,
    threadId: `new-${counter}`,
    from: "shop@example.com",
    subject: "Re: quote",
    receivedAt: new Date(),
    automatic: null,
    text: "Here is our quote",
    pdfs: [{ name: "quote.pdf", read: async () => PDF }],
    ...changes,
  };
  inbox.push(email);
  return email;
}
const collect = async () => {
  await receiveQuotes(deps);
  await closeFinishedCollections(deps);
};

beforeAll(async () => {
  pool = await createTestPool();
  await migrate(pool);
});
afterAll(() => pool.end());
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await pool.query("UPDATE cases SET status = 'REJECTED'"); // cases of earlier tests stay out of the way
  sent = [];
  inbox = [];
  spam = new Set();
  send.mockReset().mockImplementation(async (email) => {
    const threadId = `thread-${++counter}`;
    sent.push({ ...email, threadId });
    return { threadId };
  });
  saveQuote.mockReset().mockImplementation(async ({ messageId }) => `drive-${messageId}`);
  deps = {
    pool,
    deadlineMinutes: 60,
    casesFolderId: "cases",
    mail: {
      send,
      findSent: async (to, subject) => sent.find((e) => e.to === to && e.subject === subject) ?? null,
      listInbox: async () => inbox.filter((e) => !spam.has(e.id)).map((e) => e.id),
      listSpam: async () => inbox.filter((e) => spam.has(e.id)),
      read: async (id) => inbox.find((e) => e.id === id)!,
    },
    drive: { listFiles: vi.fn(), readAsPdf: vi.fn(), readSheetAsCsv: vi.fn(), saveQuote, saveProposal: vi.fn() },
  };
});

describe("email text", () => {
  it("contains the request but never the budget", () => {
    const body = requestBody("Supplier A", requisition, new Date("2027-01-01T18:00:00Z"));
    expect(body).toContain("Quantity: 4 pieces");
    expect(body).toContain("- Lockable handle (desirable)");
    expect(body).toContain("Reply deadline: 2027-01-01 18:00 UTC");
    expect(body).not.toMatch(/98765|budget/i);
  });
  it("keeps the subject on one line", () => {
    const part = "Valve\r\nBcc: someone@example.com";
    expect(requestSubject("GMT-2026-0001", { ...requisition, part })).not.toMatch(/[\r\n]/);
  });
  it("reads addresses and drops quoted text", () => {
    expect(addressOf('"Shop, Inc" <Shop@Example.com>')).toBe("shop@example.com");
    expect(addressOf("shop@example.com")).toBe("shop@example.com");
    expect(
      withoutQuotedText("Price: 900\n\nOn Tue, Dec 29, 2026 at 2:00 PM GMT Agent <a@b.com>\r\nwrote:\r\n> Hello\n> Part"),
    ).toBe("Price: 900");
  });
});

describe("allowlist", () => {
  it("blocks any other address", async () => {
    const mail = restrictRecipients(deps.mail, ["Shop+SupplierA@example.com"]);
    await mail.send({ to: A, subject: "s", text: "t" });
    await expect(mail.send({ to: B, subject: "s", text: "t" })).rejects.toThrow(EmailRejectedError);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("must be configured", () => {
    expect(loadWorkerEnv({ EMAIL_ALLOWLIST: " , " }).missing).toContain("EMAIL_ALLOWLIST");
  });
});

describe("sending", () => {
  it("emails each supplier once, separately, and starts collecting", async () => {
    const id = await newCase();
    await sendRequests(deps);
    await sendRequests(deps);
    expect(sent.map((e) => e.to)).toEqual([A, B]);
    expect(await statuses(id)).toEqual(["SENT", "SENT"]);
    const found = await row(id);
    expect(found.status).toBe("COLLECTING");
    expect(found.deadline_at.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
  });

  it("continues with the others when one address is rejected", async () => {
    const id = await newCase();
    send.mockRejectedValueOnce(new EmailRejectedError("bad address"));
    await sendRequests(deps);
    expect(await statuses(id)).toEqual(["FAILED", "SENT"]);
    expect((await row(id)).status).toBe("COLLECTING");
  });

  it("tries again later when Gmail refuses", async () => {
    const id = await newCase();
    send.mockRejectedValueOnce(new EmailNotSentError("quota"));
    await expect(sendRequests(deps)).rejects.toThrow("quota");
    expect((await row(id)).status).toBe("NEW");
    await sendRequests(deps);
    expect(sent).toHaveLength(2);
  });

  it("never resends on doubt until a person decides", async () => {
    const id = await newCase([A]);
    send.mockRejectedValueOnce(new Error("socket hang up"));
    await sendRequests(deps);
    await sendRequests(deps);
    expect((await row(id)).status).toBe("NEEDS_ATTENTION");
    expect(await reason(id)).toContain("not certain");
    expect(sent).toHaveLength(0);
    await retry(id);
    await sendRequests(deps);
    expect(sent).toHaveLength(1);
    expect((await row(id)).status).toBe("COLLECTING");
  });

  it("recognizes an email that went out just before a crash", async () => {
    const id = await newCase([A]);
    await send({ to: A, subject: requestSubject(id, requisition), text: "" });
    await pool.query("UPDATE rfqs SET status = 'SENDING' WHERE case_id = $1", [id]);
    await sendRequests(deps);
    expect(sent).toHaveLength(1);
    expect(await statuses(id)).toEqual(["SENT"]);
  });
});

describe("receiving", () => {
  let id: string;
  beforeEach(async () => {
    id = await newCase();
    await sendRequests(deps);
  });

  it("tells suppliers apart by thread, saves once, and closes when all replied", async () => {
    reply({ threadId: threadOf(id, B) });
    await collect();
    await collect();
    expect((await row(id)).status).toBe("COLLECTING");
    expect(await quotes(id)).toMatchObject([{ supplier_name: B, version: 1, is_late: false }]);
    expect(saveQuote).toHaveBeenCalledTimes(1);

    reply({ threadId: threadOf(id, A) });
    await collect();
    expect((await row(id)).status).toBe("EVALUATING");
    expect(await statuses(id)).toEqual(["ANSWERED", "ANSWERED"]);
  });

  it("keeps a correction as a new version and marks what arrives late", async () => {
    const threadId = threadOf(id, A);
    reply({ threadId });
    reply({ threadId });
    await collect();
    reply({ threadId: threadOf(id, B) });
    await collect();
    reply({ threadId });
    await collect();
    expect((await quotes(id)).map((q) => [q.supplier_name, q.version, q.is_late])).toEqual([
      [A, 1, false],
      [A, 2, false],
      [B, 1, false],
      [A, 3, true],
    ]);
  });

  it("finds a reply in Spam, but only in a conversation it started", async () => {
    await pool.query("UPDATE rfqs SET supplier_email = 'only@example.com' WHERE case_id = $1 AND supplier_name = $2", [id, B]);
    reply({ threadId: threadOf(id, A) });
    reply({ subject: `Quote ${id}`, from: "only@example.com" }); // could be a fake sender
    spam = new Set(inbox.map((e) => e.id));
    await collect();
    await collect();
    expect((await quotes(id)).map((q) => q.supplier_name)).toEqual([A]);

    spam.clear(); // a person marks it as not spam
    await collect();
    expect((await quotes(id)).map((q) => q.supplier_name)).toEqual([A, B]);
  });

  it("uses the email text when there is no PDF", async () => {
    reply({ threadId: threadOf(id, A), pdfs: [], text: "Total 900 USD" });
    await collect();
    expect(saveQuote.mock.calls[0]![0].content).toBe("Total 900 USD");
  });

  it("accepts a new thread only when the sender can be one supplier", async () => {
    reply({ subject: `Quote ${id}` }); // shop@ could be A or B
    reply({ subject: `Quote ${id}`, from: "stranger@example.com" });
    reply({ subject: "Newsletter" });
    await collect();
    expect(await quotes(id)).toEqual([]);

    const single = await newCase([A]);
    await sendRequests(deps);
    reply({ subject: `Quote ${single}` });
    await collect();
    expect(await quotes(single)).toHaveLength(1);
  });

  it("does not take automatic emails for quotes", async () => {
    reply({ threadId: threadOf(id, A), automatic: "auto-reply", pdfs: [] });
    reply({ threadId: threadOf(id, B), automatic: "bounce", pdfs: [] });
    await collect();
    expect(await quotes(id)).toEqual([]);
    expect(await statuses(id)).toEqual(["SENT", "FAILED"]);
  });

  it("asks for help with an unreadable PDF", async () => {
    reply({ threadId: threadOf(id, A), pdfs: [{ name: "q.pdf", read: async () => Buffer.from("no") }] });
    await collect();
    expect((await row(id)).status).toBe("NEEDS_ATTENTION");
    expect(await reason(id)).toContain('"q.pdf" is not a valid PDF');
  });

  it("retries an email after a temporary failure", async () => {
    reply({ threadId: threadOf(id, A) });
    saveQuote.mockRejectedValueOnce(new Error("Drive is down"));
    await collect();
    expect(await quotes(id)).toEqual([]);
    await collect();
    expect(await quotes(id)).toHaveLength(1);
  });

  it("closes at the deadline with what arrived", async () => {
    reply({ threadId: threadOf(id, A) });
    await collect();
    await pool.query("UPDATE cases SET deadline_at = now() WHERE id = $1", [id]);
    await collect();
    expect((await row(id)).status).toBe("EVALUATING");
    expect(await statuses(id)).toEqual(["ANSWERED", "EXPIRED"]);
  });

  it("asks for help with no quotes, and a retry gives more time", async () => {
    await pool.query("UPDATE cases SET deadline_at = now() WHERE id = $1", [id]);
    await collect();
    expect(await reason(id)).toContain("No quotes were received");
    await retry(id);
    await collect();
    expect((await row(id)).status).toBe("COLLECTING");
  });

  it("lets an admin close early, but not without quotes", async () => {
    const server = createApp({ pool, adminToken: "t", deadlineMinutes: 60 }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as { port: number };
    const close = async (caseId: string) =>
      (await fetch(`http://127.0.0.1:${port}/admin/cases/${caseId}/close-collection`, {
        method: "POST",
        headers: { authorization: "Bearer t" },
      })).status;
    expect(await close(id)).toBe(409);
    expect(await close("GMT-0000-0000")).toBe(404);
    reply({ threadId: threadOf(id, A) });
    await receiveQuotes(deps);
    expect(await close(id)).toBe(200);
    expect(await close(id)).toBe(409);
    server.close();
    expect((await row(id)).status).toBe("EVALUATING");
  });
});

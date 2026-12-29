import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { AGENT, listEvents } from "../src/audit.ts";
import { loadCriteria, type Roles } from "../src/config.ts";
import { migrate, withTransaction, type Pool } from "../src/db.ts";
import type { DriveStore } from "../src/integrations/drive.ts";
import { createSlack } from "../src/integrations/slack.ts";
import { createCase } from "../src/services/cases.ts";
import { postPendingMessages, type NotificationDeps } from "../src/services/notifications.ts";
import { createProposals } from "../src/services/proposal.ts";
import { registerSlackActions } from "../src/slackActions.ts";
import { flagCase } from "../src/stateMachine.ts";
import { createTestPool } from "./database.ts";

const SECRET = "test-signing-secret";
const criteria = loadCriteria();
const roles: Roles = { engineering: ["UENG"], legal: ["ULEG"], accounting: ["UACC"], director: ["UDIR"] };

let pool: Pool;
let api: Server; // a simulated Slack
let web: Server; // our service
let apiUrl: string;
let deps: NotificationDeps;
let calls: { method: string; body: any }[] = [];
let failing: string | undefined;
let counter = 0;
const saveProposal = vi.fn<DriveStore["saveProposal"]>();

const listen = async (server: Server) => {
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  pool = await createTestPool();
  await migrate(pool);
  api = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const method = req.url!.slice(1);
    const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    for (const key of ["blocks", "view"]) if (typeof body[key] === "string") body[key] = JSON.parse(body[key]);
    calls.push({ method, body });
    res.setHeader("content-type", "application/json");
    if (method === failing) return void res.end(JSON.stringify({ ok: false, error: "channel_not_found" }));
    res.end(JSON.stringify({ ok: true, ts: `ts-${calls.length}`, bot_id: "B1", user_id: "UBOT" }));
  }).listen(0);
  apiUrl = await listen(api);
  const slack = createSlack({ botToken: "xoxb-test", signingSecret: SECRET, channelId: "C1", apiUrl: `${apiUrl}/` });
  registerSlackActions(slack.app, { pool, messenger: slack.messenger, loadRoles: () => roles });
  web = createApp({ pool, deadlineMinutes: 60, slackRouter: slack.router }).listen(0);
  await listen(web);
  deps = {
    pool,
    casesFolderId: "cases",
    messenger: slack.messenger,
    drive: { listFiles: vi.fn(), readAsPdf: vi.fn(), readSheetAsCsv: vi.fn(), saveQuote: vi.fn(), saveProposal },
  };
});
afterAll(async () => {
  web.close();
  api.close();
  await pool.end();
});
beforeEach(async () => {
  await pool.query("UPDATE cases SET status = 'REJECTED'"); // earlier cases stop taking part
  await pool.query("INSERT INTO slack_messages SELECT id, 'result', 'old' FROM cases ON CONFLICT DO NOTHING");
  calls = [];
  failing = undefined;
  saveProposal.mockReset().mockResolvedValue("doc-1");
  vi.spyOn(console, "error").mockReset().mockImplementation(() => {});
});

type Verdicts = [string, string, string];
interface TestOffer {
  name: string;
  cost: string | null;
  days: number;
  months: number;
  credit: number;
  verdicts?: Verdicts;
}
const A: TestOffer = { name: "Supplier A", cost: "1000", days: 10, months: 12, credit: 30 };
const B: TestOffer = { name: "Supplier B", cost: "900", days: 20, months: 12, credit: 0 };
const C: TestOffer = { name: "Supplier C", cost: "700", days: 8, months: 6, credit: 0, verdicts: ["PASS", "FAIL", "PASS"] };

/** A case waiting for its departments. Returns its ID and the quote ID of each supplier. */
async function newCase(...offers: TestOffer[]) {
  return withTransaction(pool, async (tx) => {
    const id = (await createCase(tx, `approval-${++counter}`, criteria))!;
    const requisition = {
      part: "Ball valve <!channel>",
      quantity: "4",
      unit: "pieces",
      specifications: [{ text: "DN50 <script>", mandatory: true }],
      required_date: "2999-01-29",
      budget: "5000",
      currency: "USD",
      requester_name: "Elena Torres",
      requester_email: "elena@example.com",
    };
    await tx.query("UPDATE cases SET status = 'DEPT_REVIEW', requisition = $2 WHERE id = $1", [id, requisition]);
    const quotes: Record<string, string> = {};
    for (const { name, cost, days, months, credit, verdicts = ["PASS", "PASS", "PASS"] } of offers) {
      const extracted = { delivery_days: days, warranty_months: months, credit_days: credit, valid_until: "2999-02-28" };
      const rfq = await tx.query(
        `INSERT INTO rfqs (case_id, supplier_name, supplier_email, source, status)
         VALUES ($1, $2, $2, 'approved_list', 'ANSWERED') RETURNING id`,
        [id, name],
      );
      const quote = await tx.query(
        `INSERT INTO quotes (rfq_id, drive_file_id, file_sha256, extracted, normalized_total)
         VALUES ($1, $2, 'hash-' || $2, $3, $4) RETURNING id`,
        [rfq.rows[0].id, name, extracted, cost],
      );
      const quoteId = (quotes[name] = quote.rows[0].id);
      for (const [i, department] of ["engineering", "legal", "accounting"].entries()) {
        const checks = [{ rule: "Warranty", verdict: verdicts[i], reason: `${months} months`, evidence: { text: "x", page: 1 } }];
        await tx.query(
          "INSERT INTO reviews (quote_id, department, agent_verdict, agent_checks) VALUES ($1, $2, $3, $4)",
          [quoteId, department, verdicts[i], JSON.stringify(checks)],
        );
      }
    }
    return { id, quotes };
  });
}

async function send(payload: object, { secret = SECRET, age = 0 } = {}) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return fetch(`http://127.0.0.1:${(web.address() as AddressInfo).port}/slack/events`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    body,
  });
}
const click = (user: string, action_id: string, value: object, options?: object) =>
  send(
    {
      type: "block_actions",
      team: { id: "T1" },
      user: { id: user, username: user.toLowerCase(), team_id: "T1" },
      trigger_id: "trigger",
      response_url: `${apiUrl}/response`,
      actions: [{ type: "button", action_id, block_id: "b", value: JSON.stringify(value) }],
    },
    options,
  );
const submit = async (user: string, view: any, values: Record<string, string>) => {
  const state = Object.fromEntries(
    Object.entries(values).map(([block, value]) => [
      block,
      { value: block.startsWith("verdict_") ? { selected_option: { value } } : { value } },
    ]),
  );
  const res = await send({
    type: "view_submission",
    team: { id: "T1" },
    user: { id: user, name: user.toLowerCase(), team_id: "T1" },
    view: { ...view, id: "V1", state: { values: state } },
  });
  const text = await res.text();
  return text ? JSON.parse(text) : null;
};
const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.body);
/** Buttons are answered first and processed afterwards. */
const until = (method: string, count = 1) => vi.waitFor(() => expect(sent(method).length).toBeGreaterThanOrEqual(count));
const status = async (id: string) => (await pool.query("SELECT status FROM cases WHERE id = $1", [id])).rows[0].status;
const approvals = async (id: string) =>
  (await pool.query("SELECT * FROM approvals WHERE case_id = $1 ORDER BY id", [id])).rows;
const actions = async (id: string) => (await listEvents(pool, id)).map((e) => e.action);

async function confirmAll(id: string) {
  const people = { engineering: "UENG", legal: "ULEG", accounting: "UACC" };
  for (const [department, user] of Object.entries(people)) await click(user, "review_confirm", { caseId: id, department });
  await vi.waitFor(async () => expect(await approvals(id)).toHaveLength(3));
}

it("goes from department reviews to an approved purchase", async () => {
  const { id, quotes } = await newCase(A, B, C);
  await postPendingMessages(deps);
  await postPendingMessages(deps); // nothing is posted twice
  expect(sent("chat.postMessage").map((m) => m.text)).toEqual([
    `Engineering review · ${id}`,
    `Legal review · ${id}`,
    `Accounting review · ${id}`,
  ]);
  const legal = JSON.stringify(sent("chat.postMessage")[1].blocks);
  expect(legal).toContain("Not compliant");
  expect(legal).toContain("p. 1");
  expect(legal).not.toContain("<!channel>");

  await createProposals(deps);
  expect(await status(id)).toBe("DEPT_REVIEW"); // still waiting for people
  await confirmAll(id);
  await until("chat.update", 3);
  expect(JSON.stringify(sent("chat.update")[0].blocks)).not.toContain("review_confirm");

  await createProposals(deps);
  expect(await status(id)).toBe("DIRECTOR_REVIEW");
  const { html } = saveProposal.mock.calls[0]![0];
  expect(html).toContain("Supplier A has the best score, 95 of 100, among the 2 offers");
  expect(html).toContain("It costs 100.00 USD more than Supplier B, but it delivers 10 days sooner and gives 30 more days to pay.");
  expect(html).toContain("Legal — Warranty: 6 months");
  expect(html).toContain("Confirmed by uleg");
  expect(html).not.toContain("<script>");
  const scores = await pool.query("SELECT score FROM quotes q JOIN rfqs r ON r.id = rfq_id WHERE case_id = $1 ORDER BY q.id", [id]);
  expect(scores.rows.map((r) => r.score)).toEqual(["95.00", "77.50", null]);

  await postPendingMessages(deps);
  const director = JSON.stringify(sent("chat.postMessage")[3].blocks);
  expect(director).toContain("Recommendation: Supplier A · 1,000.00 USD before tax");
  expect(director).toContain("Alternative: Supplier B · 900.00 USD · 20 days · 77.5/100");

  const value = { caseId: id, quoteId: quotes["Supplier A"] };
  await Promise.all([click("UDIR", "purchase_approve", value), click("UDIR", "purchase_approve", value)]);
  await until("response"); // the second click is told it was already decided
  expect(await status(id)).toBe("APPROVED");
  const saved = (await approvals(id)).filter((a) => a.role === "director");
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({
    decision: "APPROVED",
    slack_user_id: "UDIR",
    quote_id: quotes["Supplier A"],
    snapshot: { supplier: "Supplier A", cost: "1000.00", currency: "USD", file_sha256: "hash-Supplier A" },
  });

  await postPendingMessages(deps);
  expect(sent("chat.postMessage").at(-1).text).toBe(`Purchase approved · ${id}`);
  expect(saveProposal.mock.lastCall![0].html).toContain("Approved by udir");
  expect((await listEvents(pool, id)).find((e) => e.action === "purchase.approved")).toMatchObject({
    actor_type: "human",
    actor_id: "UDIR",
    details: { supplier: "Supplier A", amount: "1000.00", currency: "USD" },
  });
});

it("rejects requests that Slack did not sign, or that are old", async () => {
  const { id } = await newCase(A);
  const value = { caseId: id, department: "legal" };
  expect((await click("ULEG", "review_confirm", value, { secret: "wrong" })).status).toBe(401);
  expect((await click("ULEG", "review_confirm", value, { age: 600 })).status).toBe(401);
  await sleep(100);
  expect(await approvals(id)).toHaveLength(0);
});

it("lets only the right role decide, and records the attempt", async () => {
  const { id } = await newCase(A);
  await click("ULEG", "review_confirm", { caseId: id, department: "accounting" });
  await until("response");
  expect(sent("response")[0]).toMatchObject({
    response_type: "ephemeral",
    replace_original: false,
    text: "Only Accounting can decide this. Nothing was changed.",
  });
  expect(await approvals(id)).toHaveLength(0);
  expect(await actions(id)).toContain("authorization.denied");
});

it("records a single decision when a department clicks twice", async () => {
  const { id } = await newCase(A);
  const value = { caseId: id, department: "legal" };
  await Promise.all([click("ULEG", "review_confirm", value), click("ULEG", "review_confirm", value)]);
  await until("response");
  expect(await approvals(id)).toHaveLength(1);
  expect((await actions(id)).filter((a) => a === "review.confirmed")).toHaveLength(1);
});

it("asks a reason for each corrected verdict and uses the corrected ones", async () => {
  const { id, quotes } = await newCase(A, C);
  await click("ULEG", "review_correct", { caseId: id, department: "legal" });
  await until("views.open");
  const { view } = sent("views.open")[0];
  const a = quotes["Supplier A"];
  const c = quotes["Supplier C"];
  const verdicts = { [`verdict_${a}`]: "FAIL", [`verdict_${c}`]: "PASS" };

  const errors = await submit("ULEG", view, { ...verdicts, [`reason_${c}`]: "They extended it to 12 months" });
  expect(errors).toEqual({ response_action: "errors", errors: { [`reason_${a}`]: "Say why the verdict changes" } });
  expect(await approvals(id)).toHaveLength(0);

  const other = await submit("UENG", view, { ...verdicts, [`reason_${a}`]: "x", [`reason_${c}`]: "x" });
  expect(JSON.stringify(other)).toContain("Only Legal can decide this");

  expect(
    await submit("ULEG", view, { ...verdicts, [`reason_${a}`]: "Bad history", [`reason_${c}`]: "They extended it to 12 months" }),
  ).toBeNull();
  await click("UENG", "review_confirm", { caseId: id, department: "engineering" });
  await click("UACC", "review_confirm", { caseId: id, department: "accounting" });
  await vi.waitFor(async () => expect(await approvals(id)).toHaveLength(3));
  expect((await approvals(id))[0]).toMatchObject({ role: "legal", decision: "CORRECTED" });

  await createProposals(deps);
  const { rows } = await pool.query("SELECT proposal FROM cases WHERE id = $1", [id]);
  expect(rows[0].proposal.recommendation.supplier).toBe("Supplier C");
  expect(rows[0].proposal.excluded).toMatchObject([{ supplier: "Supplier A", reasons: ["Legal — Bad history"] }]);
  expect(rows[0].proposal.warnings).toContain("Only one offer meets every requirement.");
});

it("does not let anyone confirm an offer that needs a verdict", async () => {
  const { id } = await newCase({ ...A, verdicts: ["PASS", "NEEDS_INFO", "PASS"] });
  await postPendingMessages(deps);
  expect(JSON.stringify(sent("chat.postMessage")[1].blocks)).not.toContain("review_confirm");
  await click("ULEG", "review_confirm", { caseId: id, department: "legal" });
  await until("response");
  expect(await approvals(id)).toHaveLength(0);
});

it("closes the case with the reasons when no offer is viable", async () => {
  const { id } = await newCase(C, { ...A, cost: null });
  await confirmAll(id);
  await createProposals(deps);
  expect(await status(id)).toBe("NO_VIABLE_OFFER");
  expect(saveProposal).not.toHaveBeenCalled();
  await postPendingMessages(deps);
  const text = JSON.stringify(sent("chat.postMessage").at(-1));
  expect(text).toContain("Supplier C: Legal — Warranty: 6 months");
  expect(text).toContain("Supplier A: Its price or shipping is missing");
});

it("needs a reason to reject the purchase", async () => {
  const { id } = await newCase(A, B);
  await confirmAll(id);
  await createProposals(deps);
  await click("UDIR", "purchase_reject", { caseId: id });
  await until("views.open");
  const { view } = sent("views.open")[0];
  expect(await submit("UDIR", view, { reason: "  " })).toMatchObject({ response_action: "errors" });
  expect(await submit("UENG", view, { reason: "No" })).toMatchObject({ response_action: "update" });
  expect(await status(id)).toBe("DIRECTOR_REVIEW");
  expect(await submit("UDIR", view, { reason: "Project on hold" })).toBeNull();
  expect(await status(id)).toBe("REJECTED");
  expect((await approvals(id)).at(-1)).toMatchObject({ decision: "REJECTED", reason: "Project on hold" });
});

it("does not ask the director until the document exists", async () => {
  const { id } = await newCase(A, B);
  await confirmAll(id);
  saveProposal.mockRejectedValueOnce(new Error("Drive is down"));
  await createProposals(deps);
  expect(await status(id)).toBe("DEPT_REVIEW");
  await createProposals(deps);
  expect(await status(id)).toBe("DIRECTOR_REVIEW");
});

it("announces stopped cases, and tries again if Slack fails", async () => {
  const { id } = await newCase(A);
  await withTransaction(pool, (tx) => flagCase(tx, id, AGENT, "No exchange rate configured for EUR"));
  failing = "chat.postMessage";
  await postPendingMessages(deps);
  failing = undefined;
  calls = [];
  await postPendingMessages(deps);
  await postPendingMessages(deps);
  expect(sent("chat.postMessage")).toHaveLength(1);
  expect(JSON.stringify(sent("chat.postMessage")[0])).toContain("No exchange rate configured for EUR");
});

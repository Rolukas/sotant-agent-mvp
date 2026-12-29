import type { AuditEvent } from "../audit.ts";
import type { CaseRecord, Proposal, ProposedOffer, ReviewsByDepartment } from "./proposal.ts";
import { DEPARTMENTS, type Approval, type Role } from "./reviews.ts";

export interface ProposalView extends CaseRecord {
  proposal: Proposal;
  reviews: ReviewsByDepartment;
  approvals: Approval[];
  events: AuditEvent[];
}

export const ROLE_NAMES: Record<Role, string> = {
  engineering: "Engineering",
  legal: "Legal",
  accounting: "Accounting",
  director: "Engineering Director",
};
export const driveLink = (fileId: string) => `https://drive.google.com/open?id=${encodeURIComponent(fileId)}`;
export const money = (amount: string, currency: string) =>
  `${Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
export const orDash = (value: number | null, unit: string) => (value === null ? "Not stated" : `${value} ${unit}`);

const escape = (value: unknown) =>
  String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const time = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const list = (items: string[]) => `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;
const table = (header: string[], rows: string[][]) =>
  `<table border="1" cellpadding="5"><tr>${header.map((h) => `<th>${h}</th>`).join("")}</tr>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("")}</table>`;
const link = (fileId: string, text: string) => `<a href="${driveLink(fileId)}">${escape(text)}</a>`;

/** Everything from outside (suppliers, requisition, people) is escaped. */
export function renderProposal({ id, requisition, proposal, reviews, approvals, events }: ProposalView): string {
  const { recommendation: best, alternatives, excluded, warnings, explanation } = proposal;
  const offers = [best, ...alternatives].filter((o): o is ProposedOffer => o !== null);
  const director = approvals.find((a) => a.role === "director");

  const departments = DEPARTMENTS.map((department) => {
    const approval = approvals.find((a) => a.role === department);
    const verdicts = reviews[department].map((r) => {
      const verdict = r.final_verdict === "PASS" ? "Compliant" : "Not compliant";
      const change = r.final_reason ? ` (corrected by a person: ${escape(r.final_reason)})` : "";
      return `${escape(r.supplier)}: ${verdict}${change}`;
    });
    const who = approval
      ? `${approval.decision === "CORRECTED" ? "Corrected" : "Confirmed"} by ${escape(approval.slack_user_name)}, ${time(approval.decided_at)}`
      : "Pending";
    return `<h3>${ROLE_NAMES[department]}</h3><p>${who}</p>${list(verdicts)}`;
  });

  const { budget, currency } = requisition;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<h1>Purchase proposal ${id}</h1>
<p><b>Status: ${
    director
      ? `${director.decision === "APPROVED" ? "Approved" : "Rejected"} by ${escape(director.slack_user_name)}, ${time(director.decided_at)}${director.reason ? `. Reason: ${escape(director.reason)}` : ""}`
      : "Waiting for the Engineering Director"
  }</b></p>
<h2>Recommendation</h2>
<p><b>${best ? `${escape(best.supplier)}, ${money(best.cost, best.currency)} before tax` : "None"}</b></p>
<p>${escape(explanation)}</p>
<h2>Requisition</h2>
${table(
  ["Field", "Value"],
  [
    ["Part", escape(requisition.part)],
    ["Quantity", escape(`${requisition.quantity} ${requisition.unit}`)],
    ["Required date", escape(requisition.required_date)],
    ["Budget", budget && currency ? escape(money(budget, currency)) : "Not stated"],
    ["Requested by", escape(requisition.requester_name)],
    ["Specifications", list(requisition.specifications.map((s) => `${escape(s.text)}${s.mandatory ? "" : " (desirable)"}`))],
  ],
)}
<h2>Comparison</h2>
${table(
  ["Offer", "Cost before tax", "Delivery", "Warranty", "Credit", "Score"],
  offers.map((o) => [
    link(o.drive_file_id, o.supplier),
    money(o.cost, o.currency),
    orDash(o.delivery_days, "days"),
    orDash(o.warranty_months, "months"),
    orDash(o.credit_days, "days"),
    o.score,
  ]),
)}
<h2>Excluded offers</h2>
${excluded.length > 0 ? list(excluded.map((o) => `${link(o.drive_file_id, o.supplier)}: ${o.reasons.map(escape).join(". ")}`)) : "<p>None</p>"}
<h2>Department reviews</h2>
${departments.join("\n")}
<h2>Risks and warnings</h2>
${warnings.length > 0 ? list(warnings.map(escape)) : "<p>None</p>"}
<h2>Case history</h2>
${table(
  ["When", "Who", "What"],
  events.map((e) => [
    time(e.created_at),
    escape(typeof e.details.name === "string" ? e.details.name : e.actor_id),
    escape(describe(e)),
  ]),
)}
</body></html>`;
}

function describe({ action, details }: AuditEvent): string {
  const about = [details.supplier, details.department, details.verdict, details.to, details.reason];
  const text = about.filter((v) => typeof v === "string").join(", ");
  return text ? `${action}: ${text}` : action;
}

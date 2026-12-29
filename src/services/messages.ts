import type { KnownBlock, ModalView } from "@slack/types";
import type { SlackMessage } from "../integrations/slack.ts";
import type { CaseRecord } from "./proposal.ts";
import { driveLink, money, orDash, ROLE_NAMES } from "./proposalDocument.ts";
import type { Approval, OfferReview } from "./reviews.ts";
import type { Department, Verdict } from "./rules.ts";

/** Escaped, so text from a supplier cannot mention people or forge links. */
const safe = (text: string, max = 300) =>
  (text.length > max ? `${text.slice(0, max - 1)}…` : text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const ICON: Record<Verdict, string> = { PASS: "✅", FAIL: "❌", NEEDS_INFO: "⚠️" };
const LABEL: Record<Verdict, string> = {
  PASS: "Compliant",
  FAIL: "Not compliant",
  NEEDS_INFO: "Needs a person",
};
const SECTION_LIMIT = 2900; // Slack rejects sections over 3000 characters

const section = (text: string): KnownBlock => ({
  type: "section",
  text: { type: "mrkdwn", text: text.slice(0, SECTION_LIMIT) },
});
const button = (text: string, action_id: string, value: object, style?: "primary" | "danger") => ({
  type: "button" as const,
  text: { type: "plain_text" as const, text },
  action_id,
  value: JSON.stringify(value),
  ...(style ? { style } : {}),
});
const linkButton = (text: string, fileId: string) => ({
  type: "button" as const,
  text: { type: "plain_text" as const, text },
  action_id: "open_link",
  url: driveLink(fileId),
});

/** Slack shows the time in each reader's own time zone. */
const when = (date: Date) =>
  `<!date^${Math.floor(date.getTime() / 1000)}^{date_short_pretty} {time}|${date.toISOString()}>`;
const decidedBy = (a: Approval, verb: string) =>
  `${verb} by <@${a.slack_user_id}> · ${when(a.decided_at)}${a.reason ? `\n*Reason:* ${safe(a.reason)}` : ""}`;

export function reviewMessage(
  { id, requisition }: CaseRecord,
  department: Department,
  offers: OfferReview[],
  approval: Approval | undefined,
): SlackMessage {
  const title = `${ROLE_NAMES[department]} review · ${id}`;
  const target = { caseId: id, department };
  const blocks: KnownBlock[] = [
    section(`*${title}*\n${safe(requisition.part)}, ${safe(`${requisition.quantity} ${requisition.unit}`)}`),
    ...offers.map((offer) => {
      const verdict = offer.final_verdict ?? offer.agent_verdict;
      const lines = offer.agent_checks.map((c) => {
        const page = c.verdict !== "PASS" && c.evidence?.page ? `, p. ${c.evidence.page}` : "";
        return `${ICON[c.verdict]} ${safe(c.rule)}: ${safe(c.reason)}${page}`;
      });
      if (offer.final_reason) lines.push(`✏️ Corrected: ${safe(offer.final_reason)}`);
      return section(
        `*<${driveLink(offer.drive_file_id)}|${safe(offer.supplier)}>* — ${ICON[verdict]} *${LABEL[verdict]}*\n${lines.join("\n")}`,
      );
    }),
  ];
  if (approval) {
    blocks.push(section(decidedBy(approval, approval.decision === "CORRECTED" ? "✏️ Corrected" : "✅ Confirmed")));
  } else {
    const undecided = offers.some((o) => o.agent_verdict === "NEEDS_INFO");
    blocks.push({
      type: "actions",
      elements: [
        ...(undecided ? [] : [button("Confirm review", "review_confirm", target, "primary")]),
        button(undecided ? "Decide" : "Correct", "review_correct", target),
      ],
    });
  }
  return { text: title, blocks };
}

export interface OfferChoice {
  quoteId: string;
  suggested: Verdict;
}
export interface CorrectionTarget {
  caseId: string;
  department: Department;
  offers: OfferChoice[];
}

const VERDICT_OPTIONS = (["PASS", "FAIL"] as const).map((value) => ({
  text: { type: "plain_text" as const, text: LABEL[value] },
  value,
}));

export function correctionModal(caseId: string, department: Department, offers: OfferReview[]): ModalView {
  const target: CorrectionTarget = {
    caseId,
    department,
    offers: offers.map((o) => ({ quoteId: o.quote_id, suggested: o.agent_verdict })),
  };
  return {
    type: "modal",
    callback_id: "review_correction",
    private_metadata: JSON.stringify(target),
    title: { type: "plain_text", text: "Correct review" },
    submit: { type: "plain_text", text: "Save review" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      section(`*${ROLE_NAMES[department]} · ${caseId}*\nGive a reason for every verdict you change.`),
      ...offers.flatMap((offer): KnownBlock[] => {
        const initial = VERDICT_OPTIONS.find((o) => o.value === offer.agent_verdict);
        return [
          { type: "divider" },
          {
            type: "input",
            block_id: `verdict_${offer.quote_id}`,
            label: { type: "plain_text", text: offer.supplier.slice(0, 150) },
            element: {
              type: "radio_buttons",
              action_id: "value",
              options: VERDICT_OPTIONS,
              ...(initial ? { initial_option: initial } : {}),
            },
          },
          {
            type: "input",
            block_id: `reason_${offer.quote_id}`,
            optional: true,
            label: { type: "plain_text", text: "Reason" },
            element: { type: "plain_text_input", action_id: "value", max_length: 500 },
          },
        ];
      }),
    ],
  };
}

export function directorMessage({ id, requisition, proposal }: CaseRecord, approvals: Approval[]): SlackMessage {
  const best = proposal!.recommendation!;
  const [alternative] = proposal!.alternatives;
  const decision = approvals.find((a) => a.role === "director");
  const amount = money(best.cost, best.currency);
  const lines = [
    `*Purchase approval · ${id}*`,
    `${safe(requisition.part)}, ${safe(`${requisition.quantity} ${requisition.unit}`)}`,
    "",
    `*Recommendation: ${safe(best.supplier)} · ${amount} before tax*`,
    `Delivery: ${orDash(best.delivery_days, "days")} · Warranty: ${orDash(best.warranty_months, "months")} · Score: ${best.score}/100`,
    ...(alternative
      ? [
          `Alternative: ${safe(alternative.supplier)} · ${money(alternative.cost, alternative.currency)} · ${orDash(alternative.delivery_days, "days")} · ${alternative.score}/100`,
        ]
      : []),
    "",
    safe(proposal!.explanation, 1000),
    ...proposal!.warnings.map((w) => `⚠️ ${safe(w)}`),
  ];
  const reviews = approvals
    .filter((a) => a.role !== "director")
    .map((a) => `${ROLE_NAMES[a.role]} ${a.decision === "CORRECTED" ? "✏️" : "✅"} <@${a.slack_user_id}>`);
  const view = linkButton("View proposal", proposal!.document_id!);
  const blocks: KnownBlock[] = [section(lines.join("\n")), section(reviews.join("   "))];
  if (decision) {
    blocks.push(section(decidedBy(decision, decision.decision === "APPROVED" ? "✅ *Approved*" : "❌ *Rejected*")));
    blocks.push({ type: "actions", elements: [view] });
  } else {
    blocks.push({
      type: "actions",
      elements: [
        {
          ...button("Approve", "purchase_approve", { caseId: id, quoteId: best.quote_id }, "primary"),
          confirm: {
            title: { type: "plain_text", text: "Approve this purchase?" },
            text: { type: "plain_text", text: `${best.supplier.slice(0, 200)}, ${amount} before tax.` },
            confirm: { type: "plain_text", text: "Approve" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        button("Reject", "purchase_reject", { caseId: id }, "danger"),
        view,
      ],
    });
  }
  return { text: `Purchase approval · ${id}`, blocks };
}

export function rejectionModal(caseId: string): ModalView {
  return {
    type: "modal",
    callback_id: "purchase_rejection",
    private_metadata: JSON.stringify({ caseId }),
    title: { type: "plain_text", text: "Reject purchase" },
    submit: { type: "plain_text", text: "Reject" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      section(`This closes *${caseId}*.`),
      {
        type: "input",
        block_id: "reason",
        label: { type: "plain_text", text: "Reason" },
        element: { type: "plain_text_input", action_id: "value", multiline: true, max_length: 1000 },
      },
    ],
  };
}

export function resultMessage({ id, status, proposal }: CaseRecord, approvals: Approval[]): SlackMessage {
  const best = proposal?.recommendation;
  const decision = approvals.find((a) => a.role === "director");
  if (!best || !decision) {
    const reasons = proposal?.excluded.map((o) => `• ${safe(o.supplier)}: ${safe(o.reasons.join(". "), 600)}`) ?? [];
    const text = `No viable offer · ${id}`;
    return { text, blocks: [section([`❌ *${text}*`, "No offer meets every requirement.", ...reasons].join("\n"))] };
  }
  const approved = status === "APPROVED";
  const text = `Purchase ${approved ? "approved" : "rejected"} · ${id}`;
  return {
    text,
    blocks: [
      section(
        [
          `${approved ? "✅" : "❌"} *${text}*`,
          `${safe(best.supplier)} · ${money(best.cost, best.currency)} before tax`,
          decidedBy(decision, approved ? "Approved" : "Rejected"),
          ...(approved ? ["The purchase is authorized. The agent does not place the order."] : []),
        ].join("\n"),
      ),
      { type: "actions", elements: [linkButton("View proposal", proposal.document_id!)] },
    ],
  };
}

export function errorMessage(caseId: string, reason: string): SlackMessage {
  const text = `${caseId} needs attention`;
  return {
    text,
    blocks: [
      section(`⚠️ *${text}*\n${safe(reason, 1500)}\nThe case is stopped. Fix the cause, then ask an administrator to retry it.`),
    ],
  };
}

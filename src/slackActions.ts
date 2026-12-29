import type { App, BlockAction, ButtonAction, RespondFn, ViewSubmitAction } from "@slack/bolt";
import type { Roles } from "./config.ts";
import type { Pool } from "./db.ts";
import type { Messenger } from "./integrations/slack.ts";
import { logError } from "./log.ts";
import { correctionModal, rejectionModal, type CorrectionTarget } from "./services/messages.ts";
import { refreshMessage } from "./services/notifications.ts";
import { decidePurchase, loadCase } from "./services/proposal.ts";
import {
  decideReview,
  loadReviews,
  recordDenied,
  type Correction,
  type Outcome,
  type Person,
  type Role,
} from "./services/reviews.ts";
import type { Department } from "./services/rules.ts";
import { ROLE_NAMES } from "./services/proposalDocument.ts";

export interface SlackActionDeps {
  pool: Pool;
  messenger: Messenger;
  loadRoles: () => Roles;
}

const CLOSED = "This decision was already made, or the case is no longer waiting for it.";
const FAILED = "Something went wrong and nothing was saved. Please try again.";

/** Every handler answers Slack first: it allows 3 seconds. */
export function registerSlackActions(app: App, { pool, messenger, loadRoles }: SlackActionDeps): void {
  /** Null if the person may decide; otherwise, what to tell them. */
  async function refusal(caseId: string, role: Role, person: Person): Promise<string | null> {
    if (!(await loadCase(pool, caseId))) return `I cannot find the case ${caseId}.`;
    if (loadRoles()[role].includes(person.id)) return null;
    await recordDenied(pool, caseId, person, role);
    return `Only ${ROLE_NAMES[role]} can decide this. Nothing was changed.`;
  }

  /** The decision is already saved, so a failure here must not look like a failed decision. */
  const refresh = (caseId: string, kind: string) =>
    refreshMessage(pool, messenger, caseId, kind).catch((error: unknown) =>
      logError(`Case ${caseId}: the "${kind}" message could not be updated`, error),
    );

  const tell = (respond: RespondFn, text: string) =>
    respond({ response_type: "ephemeral", replace_original: false, text });

  function onButton<T extends { caseId: string }>(
    actionId: string,
    roleOf: (value: T) => Role,
    handle: (value: T, person: Person, triggerId: string) => Promise<Outcome | "opened">,
  ) {
    app.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, respond }) => {
      await ack();
      try {
        const value = JSON.parse(action.value ?? "") as T;
        const person = personOf(body.user);
        const role = roleOf(value);
        const refused = await refusal(value.caseId, role, person);
        if (refused) return void (await tell(respond, refused));
        const outcome = await handle(value, person, body.trigger_id);
        if (outcome === "opened") return;
        await refresh(value.caseId, kindOf(role));
        if (outcome === "closed") await tell(respond, CLOSED);
        if (outcome === "incomplete") await tell(respond, "An offer still needs a verdict. Use Decide.");
      } catch (error) {
        logError(`Slack button ${actionId} failed`, error);
        await tell(respond, FAILED);
      }
    });
  }

  interface ReviewTarget {
    caseId: string;
    department: Department;
  }
  onButton<ReviewTarget>("review_confirm", (v) => v.department, (v, person) =>
    decideReview(pool, v.caseId, v.department, person),
  );
  onButton<ReviewTarget>("review_correct", (v) => v.department, async (v, _person, trigger_id) => {
    const offers = await loadReviews(pool, v.caseId, v.department);
    if (offers.some((o) => o.final_verdict)) return "closed";
    await app.client.views.open({ trigger_id, view: correctionModal(v.caseId, v.department, offers) });
    return "opened";
  });
  onButton<{ caseId: string; quoteId: string }>("purchase_approve", () => "director", (v, person) =>
    decidePurchase(pool, v.caseId, person, { approve: true, quoteId: v.quoteId }),
  );
  onButton<{ caseId: string }>("purchase_reject", () => "director", async (v, _person, trigger_id) => {
    if ((await loadCase(pool, v.caseId))?.status !== "DIRECTOR_REVIEW") return "closed";
    await app.client.views.open({ trigger_id, view: rejectionModal(v.caseId) });
    return "opened";
  });
  // Link buttons also notify the app; without an answer, Slack shows a warning.
  app.action("open_link", async ({ ack }) => ack());

  function onSubmit<T extends { caseId: string }>(
    callbackId: string,
    roleOf: (target: T) => Role,
    /** Returns the problems by field, or the decision to save. */
    read: (target: T, field: (id: string) => string) => { errors: Record<string, string> } | { save: (p: Person) => Promise<Outcome> },
  ) {
    app.view<ViewSubmitAction>(callbackId, async ({ ack, body, view }) => {
      const target = JSON.parse(view.private_metadata) as T;
      const field = (id: string) => {
        const input = view.state.values[id]?.value;
        return (input?.selected_option?.value ?? input?.value ?? "").trim();
      };
      const result = read(target, field);
      if ("errors" in result) return void (await ack({ response_action: "errors", errors: result.errors }));

      // The answer decides what the modal shows, so these few queries run before it.
      const show = (text: string) =>
        ack({
          response_action: "update",
          view: {
            type: "modal",
            title: { type: "plain_text", text: "Not saved" },
            close: { type: "plain_text", text: "Close" },
            blocks: [{ type: "section", text: { type: "plain_text", text } }],
          },
        });
      const person = personOf(body.user);
      const role = roleOf(target);
      try {
        const refused = await refusal(target.caseId, role, person);
        if (refused) return void (await show(refused));
        const outcome = await result.save(person);
        if (outcome === "recorded") await ack();
        else await show(outcome === "closed" ? CLOSED : FAILED);
      } catch (error) {
        logError(`Slack form ${callbackId} failed`, error);
        return void (await show(FAILED));
      }
      await refresh(target.caseId, kindOf(role));
    });
  }

  onSubmit<CorrectionTarget>("review_correction", (t) => t.department, ({ caseId, department, offers }, field) => {
    const errors: Record<string, string> = {};
    const corrections: Record<string, Correction> = {};
    for (const { quoteId, suggested } of offers) {
      const verdict = field(`verdict_${quoteId}`);
      const reason = field(`reason_${quoteId}`);
      if (verdict !== "PASS" && verdict !== "FAIL") errors[`verdict_${quoteId}`] = "Choose a verdict";
      else if (verdict !== suggested && !reason) errors[`reason_${quoteId}`] = "Say why the verdict changes";
      else corrections[quoteId] = { verdict, reason };
    }
    if (Object.keys(errors).length > 0) return { errors };
    return { save: (person) => decideReview(pool, caseId, department, person, corrections) };
  });
  onSubmit<{ caseId: string }>("purchase_rejection", () => "director", ({ caseId }, field) => {
    const reason = field("reason");
    if (!reason) return { errors: { reason: "Say why it is rejected" } };
    return { save: (person) => decidePurchase(pool, caseId, person, { approve: false, reason }) };
  });
}

const kindOf = (role: Role) => (role === "director" ? "director" : `review:${role}`);
const personOf = (user: { id: string; name?: string; username?: string }): Person => ({
  id: user.id,
  name: user.name ?? user.username ?? user.id,
});

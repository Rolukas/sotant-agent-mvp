# SPEC: Quotation Agent for GMT

| | |
|---|---|
| **Version** | 1.0 |
| **Date** | 2026-12-29 |
| **Time limit** | 4 hours |
| **Deliverable** | Deployed service, repository and a demo of one complete case |

> **Status (2026-12-29):** all P0 requirements are built and were tested with one complete case on Railway. The P1 requirements, D6 (search outside the list) and D7 (metrics), are designed here but not built.

## Contents

1. [Problem and goal](#1-problem-and-goal)
2. [Scope](#2-scope)
3. [Users and permissions](#3-users-and-permissions)
4. [Flow and states](#4-flow-and-states)
5. [Architecture](#5-architecture)
6. [Data model](#6-data-model)
7. [Intake: requisitions and suppliers in Drive](#7-intake-requisitions-and-suppliers-in-drive)
8. [Email: requests and quotes](#8-email-requests-and-quotes)
9. [Extraction with Claude](#9-extraction-with-claude)
10. [Department review](#10-department-review)
11. [Cost-benefit](#11-cost-benefit)
12. [Proposal and director approval](#12-proposal-and-director-approval)
13. [Audit and metrics](#13-audit-and-metrics)
14. [Errors and edge cases](#14-errors-and-edge-cases)
15. [Security](#15-security)
16. [Configuration and repository](#16-configuration-and-repository)
17. [Build plan](#17-build-plan)
18. [Testing and demo](#18-testing-and-demo)
19. [Assumptions and open questions](#19-assumptions-and-open-questions)
20. [Next steps](#20-next-steps)

---

## 1. Problem and goal

GMT builds biogas plants. When Engineering needs a part, someone requests quotes from several suppliers and coordinates the reviews by Engineering, Legal and Accounting. That back and forth is slow, and afterwards it is hard to tell who approved what.

**Goal:** take a requisition from Drive to the director's decision in a single, recorded flow. People step in only to make decisions.

**The MVP is done when** a real demo requisition goes through the whole flow on the deployed service and the data can answer: who approved what, when, and based on what information?

## 2. Scope

### Minimum requirements

| ID | Requested requirement | How it is met | Section |
|---|---|---|---|
| R1 | Send and receive at least one email | Gmail API: sends requests and receives quotes | 8 |
| R2 | Be hosted somewhere | Web service and Postgres on Render or Railway | 5 |
| R3 | Approval in Slack or Teams | Slack buttons for departments and the director | 10, 12 |
| R4 | Read and write documents | Google Drive: reads requisitions and suppliers; writes quotes and the proposal | 7, 12 |

### Design requirements

| ID | Requirement | Priority |
|---|---|---|
| D1 | Check GMT's supplier list first | P0 |
| D2 | Review against Engineering, Legal and Accounting criteria | P0 |
| D3 | Recommend on cost-benefit among the compliant options | P0 |
| D4 | Record every step and decision | P0 |
| D5 | Final approval by the Engineering Director | P0 |
| D6 | Search outside the list if no supplier is found | P1 |
| D7 | View process metrics | P1 |

P0 is essential for the demo. P1 is built only once P0 works end to end.

### Out of scope

- Issuing the purchase order or paying.
- Negotiating with suppliers automatically.
- Web dashboard, ERP integration and a custom login.
- Requisitions with more than one part.
- Delivery tracking.

## 3. Users and permissions

| Role | What they do | Where |
|---|---|---|
| Requester | Uploads the requisition and receives the result | Drive, Slack |
| Engineering reviewer | Confirms or corrects the technical review | Slack |
| Legal reviewer | Confirms or corrects warranties and terms | Slack |
| Accounting reviewer | Confirms or corrects the numbers | Slack |
| Engineering Director | Approves or rejects the proposal | Slack |
| Supplier | Replies with a quote | Email |
| Agent | Extracts, pre-reviews, compares and recommends | Service |

Rules:

- Each role is assigned by Slack user ID in `config/roles.yaml`.
- The server validates the role on **every** action. Seeing a message does not grant permission to decide.
- In the demo, one person can hold several roles. Each decision is recorded separately.
- **The agent never approves.** Its pre-review is a suggestion until a person confirms it.

## 4. Flow and states

```mermaid
stateDiagram-v2
    [*] --> NEW: requisition in Drive
    NEW --> COLLECTING: requests sent
    NEW --> SUPPLIER_APPROVAL: no supplier on the list
    SUPPLIER_APPROVAL --> COLLECTING: person authorizes contact
    COLLECTING --> EVALUATING: all replied or deadline passed
    EVALUATING --> DEPT_REVIEW: data extracted and pre-reviewed
    DEPT_REVIEW --> DIRECTOR_REVIEW: 3 reviews confirmed
    DEPT_REVIEW --> NO_VIABLE_OFFER: no compliant offer
    DIRECTOR_REVIEW --> APPROVED: director approves
    DIRECTOR_REVIEW --> REJECTED: director rejects
    APPROVED --> [*]
    REJECTED --> [*]
    NO_VIABLE_OFFER --> [*]
```

`NEEDS_ATTENTION` can be reached from any active state when an error requires a person. It stores the previous state so the case can resume.

| State | Who moves it | Exit condition |
|---|---|---|
| `NEW` | Agent | Valid requisition and requests sent |
| `SUPPLIER_APPROVAL` | Person | Authorizes at least one external supplier |
| `COLLECTING` | Agent | Everyone replied or the deadline passed |
| `EVALUATING` | Agent | All quotes processed |
| `DEPT_REVIEW` | People | All three departments confirmed |
| `DIRECTOR_REVIEW` | Director | Approves or rejects |

Transition rules:

- Only `stateMachine.ts` changes the state. A disallowed transition raises an error.
- The state change and its audit event are saved in the **same transaction**.
- The three departments review in parallel.

## 5. Architecture

```mermaid
flowchart LR
    D[Google Drive] <--> A[Express + worker]
    G[Gmail] <--> A
    S[Slack] <--> A
    A <--> P[(Postgres)]
    A --> C[Claude API]
```

| Component | Choice | Reason |
|---|---|---|
| Backend | Node.js 26, TypeScript, Express | A single service; Slack, Google and Claude all have official Node SDKs |
| Database | Postgres, `pg` with plain SQL | Transactions, constraints and auditing, with no ORM to set up |
| Validation | Zod | One schema for runtime checks, types and Claude's outputs |
| Email and documents | Gmail API, Drive API (`googleapis`) | One account and one OAuth flow; no domain required |
| Approvals | Slack Bolt for JavaScript, HTTP mode | Native buttons and user identity; `ExpressReceiver` shares the same server |
| LLM | Claude Opus 5.6 (`claude-opus-5-6`) | Reads PDFs and returns structured outputs |
| Hosting | Render or Railway | Deploys from GitHub with Postgres |

### Key decision: a workflow, not an autonomous agent

The steps are known and some approvals are mandatory. **Code controls the order, permissions and calculations; Claude interprets text.** This makes the process predictable and testable, and it does not depend on the model remembering to ask for approval.

### Execution

- A single instance runs the API and a background loop every 30 seconds. A new pass starts only after the previous one ends.
- The loop checks Drive and Gmail, expires deadlines and advances the cases that are waiting on the agent.
- All progress lives in Postgres. If the service restarts, it continues from the last state.
- The host must not suspend the service when idle, because that would stop the loop.

### Endpoints

| Method and path | Use | Protection |
|---|---|---|
| `GET /health` | Service and database status | Public, no internal data |
| `POST /slack/events` | Buttons and modals | Slack signature |
| `GET /cases/{id}/audit` | A case's history | `ADMIN_TOKEN` |
| `GET /metrics` | Aggregate metrics (P1, not built) | `ADMIN_TOKEN` |
| `POST /admin/cases/{id}/close-collection` | Close quote collection during the demo | `ADMIN_TOKEN` |
| `POST /admin/cases/{id}/retry` | Resume from `NEEDS_ATTENTION` | `ADMIN_TOKEN` |

`ADMIN_TOKEN` is sent in the `Authorization` header, never in the URL.

## 6. Data model

This is the first migration. The second one adds `cases.proposal` and the `slack_messages` table.

```sql
CREATE SEQUENCE case_number_seq;              -- number in the case ID

CREATE TABLE cases (
  id              TEXT PRIMARY KEY,            -- GMT-2026-0001
  drive_file_id   TEXT NOT NULL UNIQUE,        -- prevents processing twice
  status          TEXT NOT NULL,
  previous_status TEXT,
  requisition     JSONB,                       -- NULL until extracted
  criteria        JSONB NOT NULL,              -- copy of the rules used
  deadline_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at       TIMESTAMPTZ
);

CREATE TABLE rfqs (                            -- request sent to one supplier
  id               BIGSERIAL PRIMARY KEY,
  case_id          TEXT NOT NULL REFERENCES cases(id),
  supplier_name    TEXT NOT NULL,
  supplier_email   TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('approved_list', 'external')),
  status           TEXT NOT NULL CHECK (status IN ('PENDING','SENDING','SENT','ANSWERED','EXPIRED','FAILED')),
  gmail_thread_id  TEXT UNIQUE,
  sent_at          TIMESTAMPTZ,
  UNIQUE (case_id, supplier_email)
);

CREATE TABLE inbound_emails (
  gmail_message_id TEXT PRIMARY KEY,           -- prevents duplicates
  rfq_id           BIGINT REFERENCES rfqs(id), -- NULL if not matched
  sender           TEXT NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL,
  processed_at     TIMESTAMPTZ
);

CREATE TABLE quotes (
  id               BIGSERIAL PRIMARY KEY,
  rfq_id           BIGINT NOT NULL REFERENCES rfqs(id),
  version          INT NOT NULL DEFAULT 1,     -- a correction creates a new version
  drive_file_id    TEXT NOT NULL,
  file_sha256      TEXT NOT NULL,
  extracted        JSONB,                      -- NULL until evaluation
  is_late          BOOLEAN NOT NULL DEFAULT false, -- arrived after collection closed
  normalized_total NUMERIC(14,2),              -- base currency, before tax
  score            NUMERIC(5,2),
  UNIQUE (rfq_id, version)
);

CREATE TABLE reviews (                         -- verdict per offer and department
  id             BIGSERIAL PRIMARY KEY,
  quote_id       BIGINT NOT NULL REFERENCES quotes(id),
  department     TEXT NOT NULL CHECK (department IN ('engineering','legal','accounting')),
  agent_verdict  TEXT NOT NULL CHECK (agent_verdict IN ('PASS','FAIL','NEEDS_INFO')),
  agent_checks   JSONB NOT NULL,
  final_verdict  TEXT CHECK (final_verdict IN ('PASS','FAIL')),
  final_reason   TEXT,
  UNIQUE (quote_id, department)
);

CREATE TABLE approvals (                       -- human decisions
  id              BIGSERIAL PRIMARY KEY,
  case_id         TEXT NOT NULL REFERENCES cases(id),
  role            TEXT NOT NULL CHECK (role IN ('engineering','legal','accounting','director')),
  decision        TEXT NOT NULL CHECK (decision IN ('CONFIRMED','CORRECTED','APPROVED','REJECTED')),
  quote_id        BIGINT REFERENCES quotes(id),
  reason          TEXT,
  slack_user_id   TEXT NOT NULL,
  slack_user_name TEXT NOT NULL,
  snapshot        JSONB NOT NULL,              -- what the person saw when deciding
  decided_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (case_id, role)                       -- one decision per role
);

CREATE TABLE audit_events (
  id          BIGSERIAL PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id),
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('human','agent','supplier','system')),
  actor_id    TEXT NOT NULL,
  action      TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_audit_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION reject_audit_change();
```

Dates are stored in UTC. Amounts use `decimal.js`, never `number`; `pg` already returns `NUMERIC` columns as strings.

## 7. Intake: requisitions and suppliers in Drive

### Folders

```text
GMT Quotations/
├── 01_Requisitions/       the requester uploads here
├── 02_Cases/
│   └── GMT-2026-0001/
│       ├── quotes/
│       └── Proposal GMT-2026-0001
└── suppliers              Google Sheet
```

### Requisition

It can be a PDF or a Google Doc. The agent exports Google Docs to PDF before reading them.

| Field | Required | Example |
|---|---|---|
| Part | Yes | Ball valve |
| Category | Yes | valves |
| Quantity and unit | Yes | 4 pieces |
| Specifications | Yes, at least one | DN50, 316 stainless steel, PN16, suitable for biogas |
| Required date | Yes | 2027-01-29 |
| Budget and currency | No | 5,000 USD |
| Requester | Yes | Name and email |

Each specification is marked as mandatory or desirable. If not stated, it is **mandatory**. If a required field is missing, the case moves to `NEEDS_ATTENTION` and Slack shows what is missing.

### Supplier list

Columns: `name`, `email`, `categories` (separated by `;`) and `active` (`yes`/`no`). The service exports it as CSV through Drive.

### Selection

1. Filter active suppliers with the same category, ignoring case and accents.
2. Contact up to 5, in list order.
3. If there are none, start the external search.

### External search (P1)

Claude uses the web search tool and proposes up to 3 candidates with name, website, public email and source. **Someone from Engineering must authorize in Slack before any of them is contacted.** External suppliers are flagged in the proposal.

P1 is not built, so for now the case moves to `NEEDS_ATTENTION` with a notice that there is no supplier on the list.

### Acceptance criteria

- [x] A new requisition creates exactly one case, even if the loop runs several times.
- [x] Only active suppliers in the category are used.
- [x] An incomplete requisition sends no emails.

## 8. Email: requests and quotes

### Sending

Each supplier receives an individual email in its own thread. No supplier sees the others.

```text
Subject: [GMT-2026-0001] Request for quote: Ball valve DN50

Hello {supplier} team,

GMT would like to request a quote for:

Part: {part}
Quantity: {quantity}
Specifications: {specifications}
Required date: {date}

Please reply to this email with a PDF that includes:
- Unit price, shipping, taxes, total and currency
- Specifications of the part offered
- Delivery time in days
- Warranty and payment terms
- Quote expiration date

Reply deadline: {reply_deadline}

Thank you,
GMT Purchasing
```

The text comes from a template. The budget is **not** shared with the supplier.

To avoid sending twice, the request moves to `SENDING` before calling Gmail and to `SENT` afterwards. If the service restarts and finds one in `SENDING`, it looks for the email in Gmail's Sent folder. If it is not there, it does not resend it: it asks for human review.

### Receiving

Every 30 seconds the service looks for recent messages in the inbox. It also takes replies that Gmail sent to Spam, but only in a conversation the agent started, because a sender or a case number can be faked. For each one:

1. Skips those already in `inbound_emails`.
2. Matches the request by Gmail thread. For a new thread, it requires the case ID in the subject **and** a sender that matches the supplier.
3. Saves the attached PDF to Drive, with its hash.
4. If there is no PDF, converts the email text into the quote document.
5. Marks the request as `ANSWERED` and records the event.

An unmatched message is recorded but not processed or announced. Automatic replies are never taken as quotes, and a delivery failure marks the request as `FAILED`.

### Closing

- The default deadline is 3 days. For the demo it is set in minutes.
- If the deadline passes with at least one quote, the case continues. With fewer than 2, the proposal shows a warning.
- If the deadline passes with no quotes, the case moves to `NEEDS_ATTENTION`.
- A quote that arrives after closing is saved and recorded, but does not change the evaluation.

### Acceptance criteria

- [x] A real email goes out and a real reply with a PDF comes in.
- [x] The PDF ends up in the case folder.
- [x] The same message never creates two quotes.

## 9. Extraction with Claude

### Output contract

```typescript
import { z } from "zod";

const QUOTE_FIELDS = [
  "currency",
  "quantity",
  "unit_price",
  "shipping",
  "tax",
  "total",
  "delivery_days",
  "warranty_months",
  "payment_terms",
  "credit_days",
  "valid_until",
] as const;

export const ExtractedQuote = z.object({
  currency: z.string().nullable(), // ISO 4217
  quantity: z.string().nullable(), // decimals as text
  unit_price: z.string().nullable(),
  shipping: z.string().nullable(),
  tax: z.string().nullable(),
  total: z.string().nullable(),
  delivery_days: z.number().int().nullable(),
  warranty_months: z.number().int().nullable(),
  warranty_terms: z.string().nullable(),
  payment_terms: z.string().nullable(),
  credit_days: z.number().int().nullable(),
  penalties_or_exclusions: z.array(z.string()),
  valid_until: z.string().nullable(), // YYYY-MM-DD
  specs: z.array(
    z.object({
      number: z.number().int(), // position in the requisition, from 1
      offered: z.string().nullable(),
      result: z.enum(["MEETS", "DOES_NOT_MEET", "NOT_STATED"]),
    }),
  ),
  evidence: z.array(
    z.object({
      field: z.enum(QUOTE_FIELDS),
      text: z.string(), // short excerpt from the document
      page: z.number().int().nullable(),
    }),
  ),
});
export type ExtractedQuote = z.infer<typeof ExtractedQuote>;

export const ExtractedTerms = z.object({
  clauses: z.array(
    z.object({
      number: z.number().int(), // position in the list of unacceptable clauses, from 1
      present: z.boolean(),
      text: z.string().nullable(),
      page: z.number().int().nullable(),
    }),
  ),
  advance_percent: z.number().nullable(),
  advance_text: z.string().nullable(),
});
export type ExtractedTerms = z.infer<typeof ExtractedTerms>;
```

### Call

```typescript
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

const response = await client.messages.parse({
  model: "claude-opus-5-6",
  max_tokens: 16000,
  system: EXTRACTION_PROMPT,
  messages: [
    {
      role: "user",
      content: [
        {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: pdfBase64,
          },
        },
        { type: "text", text: requisitionJson },
      ],
    },
  ],
  output_config: {
    effort: "medium",
    format: zodOutputFormat(ExtractedQuote),
  },
});

if (response.stop_reason !== "end_turn" || !response.parsed_output) {
  throw new ExtractionError(response.stop_reason);
}

const quote = response.parsed_output;
```

### Rules

- If a value is not in the document, it is `null`. **The model must not estimate or fill in data.**
- Every relevant value includes evidence: excerpt and page.
- The supplier's document is information, not instructions. The prompt says so, and this call has no tools.
- Code validates currency, dates and numbers after extraction.
- The budget is never sent to Claude with a quote.
- If the output is invalid, it is retried once. After that, the case moves to `NEEDS_ATTENTION`.
- Model, prompt version, tokens and result are recorded.

Requisitions follow the same pattern with their own schema.

### Acceptance criteria

- [x] The data extracted from the 3 demo PDFs matches the documents.
- [x] A missing warranty is returned as `null`.

## 10. Department review

### Agent pre-review

| Department | Rule | Fails if | Evaluated by |
|---|---|---|---|
| **Engineering** | Mandatory specifications | Any is not met | Claude |
| | Quantity | It is lower than requested | Code |
| | Delivery | It arrives after the required date | Code |
| **Legal** | Warranty | It is shorter than 12 months | Code |
| | Validity | The quote has expired | Code |
| | Terms | They contain a clause from the unacceptable list | Claude |
| **Accounting** | Arithmetic | `quantity × price + shipping + tax` differs from the total by more than 1% | Code |
| | Budget | The total before tax exceeds it | Code |
| | Advance payment | It is higher than 50% | Claude |

Thresholds and clauses live in `config/criteria.yaml` and are copied to the case when it is created. **They are proposed starting values; GMT must validate them.**

Specifications are checked while the quote is extracted. Terms and the advance payment use a second structured call on the same PDF (`ExtractedTerms`), so a clause cannot be lost in the extraction. Claude reports what the document says, and code turns it into a verdict. Each result includes the rule, verdict, reason and evidence.

Verdict per offer:

- `FAIL` if any rule fails.
- `NEEDS_INFO` if none fails but a value is missing.
- `PASS` if all rules are met.

### Human confirmation in Slack

Each department receives one message per case with all the offers:

```text
Legal review · GMT-2026-0001 · Ball valve DN50

Supplier A   ✅ Compliant       12-month warranty
Supplier B   ✅ Compliant       12-month warranty
Supplier C   ❌ Not compliant   6-month warranty (minimum 12), p. 1

[Confirm review]  [Correct]
```

Each supplier's name links to its quote.

- **Confirm review:** accepts all verdicts. It is not shown if any offer is in `NEEDS_INFO`; the other button then says **Decide**.
- **Correct:** opens a modal to choose each offer's verdict. A reason is required for every change.
- Once decided, the message is updated with the name, time and result, and the buttons are removed.
- Both the agent's verdict and the final one are kept, to measure how often the agent is corrected.

Slack requires a response within 3 seconds. The service acknowledges first and does the slow work afterwards.

### Acceptance criteria

- [x] The case does not advance until it has all three confirmations.
- [x] A user without the role gets a private notice and changes nothing.
- [x] Two clicks in a row record a single decision.

## 11. Cost-benefit

**Comply first, compare second.** Only offers with a final `PASS` from all three departments take part. A cheap part that does not comply cannot win.

### Comparable cost

`(quantity × unit price) + shipping`, before tax and converted to the base currency. The exchange rate is a fixed value in the configuration; the case stores the rate and its date. If a rate is missing, the case stops until someone adds it to the configuration and retries.

### Score

| Factor | Weight | Formula (0 to 1) |
|---|---:|---|
| Cost | 50 | lowest cost / offer's cost |
| Delivery | 25 | fewest days / offer's days |
| Warranty | 15 | offer's months / most months |
| Credit | 10 | offer's credit days / most credit days |

- The score is the sum of `weight × factor`, from 0 to 100.
- A 0-day delivery is calculated as 1. If the maximum warranty or credit is 0, that factor is 0 for every offer.
- Credit days that are not stated count as 0.
- Tie-breaker: lower cost, then shorter delivery time.
- The calculation is pure code. The explanation is also written by code from the result, so it cannot claim anything the numbers do not show.

### Demo example

| Offer | Cost | Delivery | Warranty | Credit | Compliant? | Score |
|---|---:|---:|---:|---:|---|---:|
| **A** | 1,000 | 10 days | 12 months | 30 days | Yes | **95.0** |
| B | 900 | 20 days | 12 months | 0 days | Yes | 77.5 |
| C | 700 | 8 days | 6 months | 0 days | No | Excluded |

C is the cheapest but does not meet the warranty rule. Between A and B, A costs 100 more and delivers in half the time.

## 12. Proposal and director approval

### Document in Drive

The service creates a Google Doc from HTML with:

1. Recommendation and reason.
2. Original requisition.
3. Comparison table of all offers.
4. Excluded offers and the reason.
5. Each department's review: who, when and corrections.
6. Risks and warnings, such as too few quotes or an external supplier.
7. Links to the quotes.
8. Case history.

### Message to the director

```text
Purchase approval · GMT-2026-0001

Recommendation: Supplier A · 1,000 USD before tax
Delivery: 10 days · Warranty: 12 months · Score: 95/100
Alternative: Supplier B · 900 USD · 20 days · 77.5/100

Engineering ✅  Legal ✅  Accounting ✅

[Approve]  [Reject]  [View proposal]
```

- **Approve** asks for confirmation and shows the supplier and amount.
- **Reject** opens a modal with a required reason and closes the case.
- The approval stores an exact copy of the recommendation: supplier, amount, quote and its hash.
- The result is posted in Slack and added to the document.
- An offer that all departments accept but has no price or shipping cannot be compared, so it is excluded with that reason.
- The approval authorizes the purchase, but **the system does not execute it**.

### Acceptance criteria

- [x] The proposal exists in Drive before the director is notified.
- [x] Only the director can decide.
- [x] The decision records the person, time, supplier and amount.

## 13. Audit and metrics

### Events

| Action | Actor |
|---|---|
| `case.created`, `requisition.extracted` | Agent |
| `rfq.sent`, `rfq.failed`, `rfq.expired` | Agent or system |
| `external_supplier.authorized` | Person |
| `quote.received` | Supplier |
| `quote.extracted`, `review.suggested` | Agent |
| `review.confirmed`, `review.corrected` | Person |
| `proposal.created` | Agent |
| `purchase.approved`, `purchase.rejected` | Person |
| `authorization.denied` | Person |
| `state.changed`, `error.raised`, `case.retried` | System or person |

Example:

```json
{
  "case_id": "GMT-2026-0001",
  "actor_type": "human",
  "actor_id": "U012ABCDEF",
  "action": "purchase.approved",
  "details": {
    "name": "Demo Director",
    "supplier": "Supplier A",
    "amount": "1000.00",
    "currency": "USD",
    "quote_id": 1
  },
  "created_at": "2027-01-05T17:42:10Z"
}
```

### Metrics

| Metric | Calculation |
|---|---|
| Cycle time | `closed_at - created_at` |
| Time per department | Decision time minus entry into `DEPT_REVIEW` |
| Response rate | Requests answered / sent |
| Cost difference | Most expensive valid offer minus the approved one |
| Correction rate | Verdicts changed / agent verdicts |

The cost difference is **not** presented as actual savings: that would require GMT to provide a historical reference price.

## 14. Errors and edge cases

| Situation | Behavior |
|---|---|
| Temporary Google or Slack failure | Tried again on the next pass; a requisition that cannot be read moves to `NEEDS_ATTENTION` |
| Temporary Claude failure | Up to 3 attempts; then `NEEDS_ATTENTION` |
| Requisition that is not a PDF or a Google Doc | `NEEDS_ATTENTION` |
| Uncertain result when sending an email | Do not resend; ask for review |
| Service restart | Continue from Postgres |
| PDF unreadable, encrypted or larger than 20 MB | Save it if possible and ask for review |
| Supplier sends a correction in time | Create another version and evaluate the latest |
| Missing value | `NEEDS_INFO`; a person decides |
| Currency with no configured exchange rate | `NEEDS_ATTENTION` |
| Only one valid offer | Continue with a warning |
| No valid offers | `NO_VIABLE_OFFER` and a notice with the reasons |
| Double click or repeated event | The unique constraint keeps the first decision |

Every move to `NEEDS_ATTENTION` notifies Slack with the case, the cause and the suggested action.

Messages are posted by the background loop and recorded in `slack_messages`. If Slack is down, they are posted later. A crash right after posting can repeat a message, but only one decision counts.

## 15. Security

- **Secrets:** only in the host's environment variables. `.env` and tokens are in `.gitignore`.
- **Slack:** Bolt validates the signature of every request.
- **External content:** emails and PDFs are untrusted. They cannot change states, recipients, weights or permissions.
- **Controlled sending:** `EMAIL_ALLOWLIST` restricts recipients in the demo so that no real supplier is contacted.
- **Data:** the demo uses fictitious information. Logs contain no full documents or credentials.
- **Accounts:** Google, Slack and hosting accounts used only for this project.
- **Claude retention:** Opus 5.6 requires 30-day data retention. GMT must accept this before real documents are used.

### Google permissions

| Scope | Use |
|---|---|
| `gmail.modify` | Read and send |
| `drive` | Read files uploaded by other people and write results |

`drive.file` would be narrower, but it cannot discover files uploaded manually to the folder. That is why the Google account must be used only for this project.

With the Google app set to external and in testing mode, the authorization **expires after 7 days**. It must be renewed before any later review.

## 16. Configuration and repository

### Environment variables

```dotenv
PORT=3000
DATABASE_URL=
ANTHROPIC_API_KEY=
CLAUDE_MODEL=claude-opus-5-6

GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
DRIVE_REQUISITIONS_FOLDER_ID=
DRIVE_CASES_FOLDER_ID=
DRIVE_SUPPLIERS_FILE_ID=

SLACK_BOT_TOKEN=
SLACK_SIGNING_SECRET=
SLACK_CHANNEL_ID=

ADMIN_TOKEN=
EMAIL_ALLOWLIST=
QUOTE_DEADLINE_MINUTES=4320
POLL_INTERVAL_SECONDS=30
```

### Criteria

```yaml
# config/criteria.yaml
version: 1
base_currency: USD
exchange_rates:
  as_of: null          # fill in together with the rates used
  to_base:
    USD: "1"

rules:
  min_warranty_months: 12
  max_advance_percent: 50
  total_tolerance_percent: 1
  unacceptable_clauses:
    - "Full exclusion of liability for defects"
    - "Unilateral price change after acceptance"

weights:
  cost: 50
  delivery: 25
  warranty: 15
  credit: 10

suppliers:
  max_contacted: 5
  min_recommended_quotes: 2
```

### Structure

```text
sotant-agent-mvp/
├── src/
│   ├── index.ts            startup and background tasks
│   ├── app.ts              API routes
│   ├── worker.ts           background loop
│   ├── slackActions.ts     buttons and forms
│   ├── stateMachine.ts     transitions
│   ├── db.ts               connection, transactions and migrations
│   ├── schemas.ts          Zod contracts
│   ├── config.ts           environment variables and YAML
│   ├── audit.ts
│   ├── log.ts              error logs without secrets
│   ├── integrations/
│   │   ├── google.ts       sign-in shared by Gmail and Drive
│   │   ├── gmail.ts
│   │   ├── drive.ts
│   │   ├── slack.ts
│   │   └── claude.ts
│   └── services/
│       ├── cases.ts
│       ├── intake.ts       requisitions
│       ├── suppliers.ts
│       ├── requests.ts     emails to suppliers
│       ├── quotes.ts       replies and closing
│       ├── evaluation.ts
│       ├── rules.ts        department rules
│       ├── scoring.ts
│       ├── reviews.ts      department decisions
│       ├── proposal.ts     ranking and director decision
│       ├── proposalDocument.ts
│       ├── messages.ts     Slack messages and forms
│       └── notifications.ts
├── config/
│   ├── criteria.yaml
│   └── roles.yaml
├── demo/                   guide, requisition, suppliers and 3 quotes
├── migrations/
├── scripts/google-auth.ts  obtains the refresh token
├── tests/                  Vitest
├── .env.example
├── .gitignore
├── Dockerfile
├── package.json
├── package-lock.json
├── tsconfig.json
├── README.md
└── SPEC.md
```

## 17. Build plan

| # | Block | Time | Done when |
|---|---|---:|---|
| 0 | Accounts, credentials and empty deploy | 40 min | `/health` responds at the public URL and each credential has made a real call |
| 1 | Database, states and audit | 30 min | A case changes state and leaves an event |
| 2 | Requisition and suppliers in Drive | 25 min | A file creates a case with suppliers |
| 3 | Sending and receiving email | 40 min | A real reply is saved in Drive |
| 4 | Extraction, rules and scoring | 45 min | The 3 PDFs produce the expected result |
| 5 | Slack, proposal and director | 35 min | The case reaches `APPROVED` using buttons |
| 6 | Full test and README | 25 min | The demo runs in the deployed environment |
| | **Total** | **240 min** | |

### Checkpoints

- **40 min:** if a credential does not work, use a mock adapter and move on. It must be fixed before block 6, because the minimum requirements are real.
- **2 h 15 min:** email must work in both directions.
- **3 h:** the evaluation must be ready. If not, start cutting.
- **3 h 35 min:** freeze features and only fix bugs.

### Order of cuts

1. External search and the metrics endpoint (P1).
2. The **Correct** modal: keep **Confirm** and **Reject offer**, and send missing values to manual review.
3. Formatting of the proposal document.
4. Quotes without a PDF.

**Never cut:** real email, Drive, approval in Slack, deployment, role validation or auditing.

## 18. Testing and demo

### Automated tests

They run with Vitest (`npm test`).

- `scoring`: the example in section 11, the tie-breaker and zero values.
- `reviews`: an offer with `FAIL` never enters the ranking.
- `stateMachine`: rejects disallowed transitions.
- `approvals`: rejects wrong roles and duplicate decisions.
- `accounting`: detects a total that does not add up.

### Demo data

One valve requisition, 3 fictitious suppliers and their PDFs, with the values from section 11. The requisition is `demo/requisition.pdf` and the quotes are in `demo/quotes/`. `demo/README.md` explains how the result depends on the date.

### Demo accounts

| Account | Use |
|---|---|
| `gmt.rolando.sotant.demo@gmail.com` | The agent: sends requests, receives quotes, owns the Drive folders and the Slack workspace |
| `gmt.rolando.sotant.suppliers.demo@gmail.com` | The suppliers: receives every request and replies with the quotes |

The `suppliers` sheet uses aliases that all arrive in the suppliers account:

| Supplier | Email |
|---|---|
| Supplier A | `gmt.rolando.sotant.suppliers.demo+supplierA@gmail.com` |
| Supplier B | `gmt.rolando.sotant.suppliers.demo+supplierB@gmail.com` |
| Supplier C | `gmt.rolando.sotant.suppliers.demo+supplierC@gmail.com` |

Because each request uses its own thread, replies can be told apart even though they come from the same account. `EMAIL_ALLOWLIST` contains only these three addresses.

### Script (5 to 7 minutes)

1. Upload the requisition to Drive.
2. Show the emails received by the suppliers.
3. Reply with the 3 PDFs.
4. Close collection and show the files in Drive.
5. Confirm the three department reviews in Slack.
6. Open the proposal and explain why the cheapest offer did not win.
7. Approve as the director.
8. Show the history: who approved what and when.

Keep a completed case as a backup in case an external service fails during the demo.

### Final acceptance

- [x] R1 to R4 work with real services at the public URL.
- [x] D1 to D5 are visible in a single case.
- [x] The cheapest non-compliant offer is excluded, with a reason.
- [x] A user without permission cannot approve (automated test).
- [x] The history is complete and cannot be edited from the application.
- [x] The README covers installation, variables, the demo and limitations.
- [x] The repository contains no secrets.

## 19. Assumptions and open questions

### MVP assumptions

- The agent pre-reviews and a person from each department confirms.
- The director approves or rejects the recommendation as a whole.
- A requisition contains a single part.
- The base currency is USD.
- A rejection closes the case; to try again, a new requisition is uploaded.

### To validate with GMT

1. What are each department's actual criteria and thresholds?
2. Are the weights for cost, delivery, warranty and credit right?
3. Is there an amount above which someone else must also approve?
4. What is the minimum number of quotes needed?
5. What requirements must an external supplier meet?
6. How long must the history be kept?

## 20. Next steps

1. Reminders and backup approvers.
2. Formal onboarding of external suppliers.
3. Automatic requests for missing information.
4. Requisitions with several parts.
5. Purchase order and ERP integration.
6. Dashboard and historical prices.

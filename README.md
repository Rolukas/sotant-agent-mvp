# GMT Quotation Agent

An agent that takes a part requisition from Google Drive to an approved purchase. It asks suppliers for quotes by email, reviews them against each department's rules, recommends the best option and asks for approval in Slack. Every step is recorded, so it can always answer: **who approved what, when, and based on what?**

Built as an MVP for GMT, a company that builds biogas plants. The full design is in [SPEC.md](SPEC.md), and [demo/README.md](demo/README.md) explains how to run a complete case.

## How it works

```mermaid
flowchart TD
    A[Requisition added to a Drive folder] --> B[Agent reads it and picks suppliers from GMT's list]
    B --> C[One email per supplier]
    C --> D[Replies saved in Drive]
    D --> E[Agent reads the quotes and applies each department's rules]
    E --> F{{Engineering, Legal and Accounting confirm or correct in Slack}}
    F --> G[Agent ranks the compliant offers and writes the proposal in Drive]
    G --> H{{Engineering Director approves or rejects in Slack}}
    H --> I[Decision recorded]
```

1. **Start.** Someone adds a PDF or Google Doc to the requisitions folder. The agent checks it every 30 seconds.
2. **Request.** It contacts the active suppliers for that category. The budget is never shared with them.
3. **Collect.** It waits until everyone replies or the deadline passes. Corrections are kept as new versions.
4. **Review.** It suggests a verdict per offer and department, with the reason. People confirm it or correct it.
5. **Recommend.** Only offers approved by all three departments are compared.
6. **Decide.** The director approves or rejects. The agent never buys anything.

## Main decisions

- **A workflow, not an autonomous agent.** Claude reads documents and returns structured data. Code controls the order, permissions, rules and calculations, so results are predictable and testable.
- **Comply first, compare second.** A cheap offer that breaks a rule cannot win.
- **A missing value is never guessed.** It is marked for a person to decide.
- **No duplicate emails.** If it is uncertain whether an email went out, the agent stops and asks instead of sending it again.
- **History that the application cannot change.** Each change of state is saved together with its audit event, and the database rejects edits to past events.

### Rules and score

| Department | Checks |
|---|---|
| Engineering | Mandatory specifications, quantity, delivery date |
| Legal | Minimum warranty, validity, unacceptable clauses |
| Accounting | The total adds up, budget, advance payment |

| Cost | Delivery | Warranty | Credit |
|---:|---:|---:|---:|
| 50 | 25 | 15 | 10 |

Thresholds and weights are in [config/criteria.yaml](config/criteria.yaml). They are assumptions to validate with GMT. Each case keeps a copy of the ones it used.

## Technology

Node.js 26 and TypeScript (run directly, with no build step), Express, Postgres, Zod, the Claude API, Gmail and Drive APIs, and Slack Bolt. It runs as a single service on Railway.

## Run it locally

You need Node.js 26. Docker and a Postgres installation are not required.

```bash
npm ci
npm test
npm run typecheck
```

The tests simulate Google, Slack and Claude, so they need no credentials and send nothing.

To start the service, open two terminals:

```bash
cp .env.example .env
npm run db:dev
```

```bash
npm run dev
```

`http://localhost:3000/health` should answer `{"status":"ok","database":"ok"}`. Until every setting below is filled in, only the API runs, and the log lists what is missing.

> Do not run two copies of the agent with the same accounts, for example locally and on Railway. Both would process the same requisitions and email the suppliers twice.

## Settings

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection. Required |
| `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` | Claude API |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | Gmail and Drive access |
| `DRIVE_REQUISITIONS_FOLDER_ID` | Folder where requisitions are added |
| `DRIVE_CASES_FOLDER_ID` | Folder where quotes and proposals are saved |
| `DRIVE_SUPPLIERS_FILE_ID` | Google Sheet with GMT's suppliers |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_CHANNEL_ID` | Reviews and approvals |
| `EMAIL_ALLOWLIST` | The only addresses the agent may email. `*` allows any |
| `ADMIN_TOKEN` | Protects the history and admin routes. Without it they stay closed |
| `QUOTE_DEADLINE_MINUTES` | Time suppliers have to reply. Default: 4320 (3 days) |
| `POLL_INTERVAL_SECONDS` | How often it checks Drive and Gmail. Default: 30 |

Never commit `.env`.

### Google

1. In Google Cloud, enable the Gmail and Drive APIs and create an OAuth client of type **Desktop app**.
2. Add its ID and secret to `.env`, then sign in with the account the agent will use:
   ```bash
   npm run google:auth -- agent@example.com
   ```
   This saves the refresh token in `.env`. Use an account dedicated to this project.
3. In Drive, create the two folders and a Google Sheet with the columns of [demo/suppliers.csv](demo/suppliers.csv).

While the Google app is in testing mode, the sign-in **expires after 7 days** and must be repeated.

### Slack

1. Create an app with the `chat:write` bot scope and install it in the workspace.
2. Turn on **Interactivity** with the URL `https://<your-domain>/slack/events`.
3. Invite the app to the channel.
4. In [config/roles.yaml](config/roles.yaml), set the Slack user IDs that may decide for each role.

### Railway

1. Create a project from this repository and add a Postgres database. Railway uses the [Dockerfile](Dockerfile).
2. Add the settings to the service. For the database, use the reference `${{Postgres.DATABASE_URL}}`.
3. Generate a public domain and check `/health`.

Migrations run when the service starts. Use a single instance that does not sleep.

## Routes

| Route | Use | Protection |
|---|---|---|
| `GET /health` | Service and database status | Public |
| `POST /slack/events` | Slack buttons and forms | Slack signature |
| `GET /cases/:id/audit` | Full history of a case | `ADMIN_TOKEN` |
| `POST /admin/cases/:id/close-collection` | Stop waiting for more quotes | `ADMIN_TOKEN` |
| `POST /admin/cases/:id/retry` | Continue a stopped case | `ADMIN_TOKEN` |

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<your-domain>/cases/GMT-2026-0001/audit
```

## Limitations

- **Only suppliers on GMT's list are contacted.** If there is none for a category, the case stops and Slack says so. Searching for suppliers outside the list is designed in the spec but not built.
- There is no metrics page yet. The data needed for it is already recorded.
- One part per requisition, and no purchase order or payment.
- If a quote cannot be read, for example because it has a password, the case stops. It is not yet possible to skip that supplier and continue.
- A reply that cannot be matched to a request is recorded but not announced. Suppliers should reply in the same conversation.
- Only the first PDF of each reply is read. Any others are noted in the history.
- Exchange rates are fixed values in the configuration. Only USD is set up.
- For the demo, one person holds the four roles. In production they should be different people.
- Some Claude models, including the default one, require 30-day data retention. GMT should accept this before using real documents.

## Project structure

| Path | Contents |
|---|---|
| `src/services/` | Each step of the process: intake, requests, quotes, evaluation, reviews, proposal |
| `src/services/rules.ts`, `scoring.ts` | Department rules and score, with no AI |
| `src/integrations/` | Google, Slack and Claude |
| `src/stateMachine.ts`, `audit.ts` | Case states and history |
| `config/` | Rules, weights and roles |
| `migrations/` | Database schema |
| `tests/` | Automated tests with a real Postgres |
| `demo/` | Demo files and guide |

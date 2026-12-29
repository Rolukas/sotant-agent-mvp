import { createApp } from "./app.ts";
import { loadCriteria, loadEnv, loadRoles, loadWorkerEnv, type WorkerEnv } from "./config.ts";
import { createPool, migrate } from "./db.ts";
import { createDocumentReader } from "./integrations/claude.ts";
import { createDriveStore } from "./integrations/drive.ts";
import { createMailStore, restrictRecipients } from "./integrations/gmail.ts";
import { createGoogleAuth } from "./integrations/google.ts";
import { evaluateCases, type EvaluationDeps } from "./services/evaluation.ts";
import { discoverRequisitions, prepareNewCases, type IntakeDeps } from "./services/intake.ts";
import { closeFinishedCollections, receiveQuotes, type QuoteDeps } from "./services/quotes.ts";
import { sendRequests, type RequestDeps } from "./services/requests.ts";
import { startWorker } from "./worker.ts";

const env = loadEnv();
// Fail at startup, not mid-case, if a config file is invalid.
loadCriteria();
loadRoles();

const pool = createPool(env.DATABASE_URL);
const applied = await migrate(pool);
if (applied.length > 0) console.log("Migrations applied:", applied.join(", "));

const server = createApp({
  pool,
  adminToken: env.ADMIN_TOKEN,
  deadlineMinutes: env.QUOTE_DEADLINE_MINUTES,
}).listen(env.PORT, (error) => {
  if (error) throw error;
  console.log(`Listening on port ${env.PORT}`);
});

function runWorker(settings: WorkerEnv) {
  const auth = createGoogleAuth({
    clientId: settings.GOOGLE_CLIENT_ID,
    clientSecret: settings.GOOGLE_CLIENT_SECRET,
    refreshToken: settings.GOOGLE_REFRESH_TOKEN,
  });
  const drive = createDriveStore(auth);
  const reader = createDocumentReader(settings.ANTHROPIC_API_KEY, env.CLAUDE_MODEL);
  const mail = restrictRecipients(createMailStore(auth), settings.EMAIL_ALLOWLIST);
  const intake: IntakeDeps = {
    pool,
    drive,
    reader,
    requisitionsFolderId: settings.DRIVE_REQUISITIONS_FOLDER_ID,
    suppliersFileId: settings.DRIVE_SUPPLIERS_FILE_ID,
    loadCriteria,
  };
  const requests: RequestDeps = { pool, mail, deadlineMinutes: env.QUOTE_DEADLINE_MINUTES };
  const quotes: QuoteDeps = { pool, mail, drive, casesFolderId: settings.DRIVE_CASES_FOLDER_ID };
  const evaluation: EvaluationDeps = { pool, drive, reader, loadCriteria };
  return startWorker(
    [
      { name: "discover requisitions", run: () => discoverRequisitions(intake) },
      { name: "prepare new cases", run: () => prepareNewCases(intake) },
      { name: "send requests", run: () => sendRequests(requests) },
      {
        // Together: if Gmail cannot be read, no case may close, because replies could be waiting.
        name: "receive quotes",
        run: async () => {
          await receiveQuotes(quotes);
          await closeFinishedCollections(quotes);
        },
      },
      { name: "evaluate quotes", run: () => evaluateCases(evaluation) },
    ],
    env.POLL_INTERVAL_SECONDS * 1000,
  );
}

const workerEnv = loadWorkerEnv();
const worker = workerEnv.env ? runWorker(workerEnv.env) : undefined;
if (workerEnv.missing) {
  console.warn(`Background loop is OFF. Missing settings: ${workerEnv.missing.join(", ")}`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const closed = new Promise((resolve) => server.close(resolve));
    void Promise.all([closed, worker?.stop()])
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

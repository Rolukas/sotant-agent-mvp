import { createApp } from "./app.ts";
import { loadCriteria, loadEnv, loadRoles, loadWorkerEnv, type WorkerEnv } from "./config.ts";
import { createPool, migrate } from "./db.ts";
import { createDocumentReader } from "./integrations/claude.ts";
import { createDriveStore } from "./integrations/drive.ts";
import { createGoogleAuth } from "./integrations/google.ts";
import { discoverRequisitions, prepareNewCases, type IntakeDeps } from "./services/intake.ts";
import { startWorker } from "./worker.ts";

const env = loadEnv();
// Fail at startup, not mid-case, if a config file is invalid.
loadCriteria();
loadRoles();

const pool = createPool(env.DATABASE_URL);
const applied = await migrate(pool);
if (applied.length > 0) console.log("Migrations applied:", applied.join(", "));

const server = createApp({ pool, adminToken: env.ADMIN_TOKEN }).listen(env.PORT, (error) => {
  if (error) throw error;
  console.log(`Listening on port ${env.PORT}`);
});

function runWorker(settings: WorkerEnv) {
  const auth = createGoogleAuth({
    clientId: settings.GOOGLE_CLIENT_ID,
    clientSecret: settings.GOOGLE_CLIENT_SECRET,
    refreshToken: settings.GOOGLE_REFRESH_TOKEN,
  });
  const intake: IntakeDeps = {
    pool,
    drive: createDriveStore(auth),
    reader: createDocumentReader(settings.ANTHROPIC_API_KEY, env.CLAUDE_MODEL),
    requisitionsFolderId: settings.DRIVE_REQUISITIONS_FOLDER_ID,
    suppliersFileId: settings.DRIVE_SUPPLIERS_FILE_ID,
    loadCriteria,
  };
  return startWorker(
    [
      { name: "discover requisitions", run: () => discoverRequisitions(intake) },
      { name: "prepare new cases", run: () => prepareNewCases(intake) },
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

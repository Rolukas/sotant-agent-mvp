// Local Postgres without Docker. Data stays in .pgdata between runs.
import { existsSync } from "node:fs";
import EmbeddedPostgres from "embedded-postgres";

const server = new EmbeddedPostgres({
  databaseDir: ".pgdata",
  user: "postgres",
  password: "postgres",
  port: 5433,
  persistent: true,
});

const isNew = !existsSync(".pgdata/PG_VERSION");
if (isNew) await server.initialise();
await server.start();
if (isNew) await server.createDatabase("gmt");
console.log("Postgres ready: postgres://postgres:postgres@localhost:5433/gmt");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await server.stop();
    process.exit(0);
  });
}

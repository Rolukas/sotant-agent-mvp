import { randomBytes } from "node:crypto";
import { inject } from "vitest";
import { createPool, type Pool } from "../src/db.ts";

/** A new, empty database, so test files never see each other's cases. */
export async function createTestPool(): Promise<Pool> {
  const url = new URL(inject("databaseUrl"));
  const name = `test_${randomBytes(6).toString("hex")}`;
  const admin = createPool(url.href);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  url.pathname = name;
  return createPool(url.href);
}

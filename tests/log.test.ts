import { expect, it, vi } from "vitest";
import { logError } from "../src/log.ts";

it("never prints the request attached to an API error", () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const config = { data: "refresh_token=secret-value" };
  logError("Task failed", Object.assign(new Error("Not found"), { status: 404, config }));
  logError("Task failed", Object.assign(new Error("invalid_grant"), { status: 400, config }));
  logError("Task failed", Object.assign(new Error("bug"), { config, cause: config }));
  const output = print.mock.calls.flat();
  expect(output.every((part) => typeof part === "string")).toBe(true);
  expect(output.join()).not.toContain("secret-value");
  expect(output[0]).toBe("Task failed: Error: Not found (status 404)");
  expect(output[1]).toContain("npm run google:auth");
});

import { describe, expect, it } from "vitest";
import { setEnvValue } from "../scripts/env-file.ts";

describe("setEnvValue", () => {
  it("replaces only the matching variable", () => {
    expect(setEnvValue("A=1\nTOKEN=\nTOKEN_B=2\n", "TOKEN", "x$&y")).toBe("A=1\nTOKEN=x$&y\nTOKEN_B=2\n");
  });
  it("adds a missing variable, even without a final newline", () => {
    expect(setEnvValue("A=1", "TOKEN", "x")).toBe("A=1\nTOKEN=x\n");
    expect(setEnvValue("", "TOKEN", "x")).toBe("TOKEN=x\n");
  });
});

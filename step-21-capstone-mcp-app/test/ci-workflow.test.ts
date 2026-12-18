import { describe, expect, it } from "vitest";
import yml from "../../.github/workflows/step-21-tests.yml?raw";

describe("CI workflow (.github/workflows/step-21-tests.yml)", () => {
  it("uses its own Neon test concurrency group (pair D) without cancelling in-progress runs", () => {
    expect(yml).toMatch(/group:\s*neon-test-pair-d/);
    expect(yml).toMatch(/cancel-in-progress:\s*false/);
  });

  it("reads STEP21_TEST_DATABASE_URL into .env.neon and runs typecheck, architecture check, tests, and dry-run builds", () => {
    expect(yml).toContain("secrets.STEP21_TEST_DATABASE_URL");
    expect(yml).toContain("npm run typecheck");
    expect(yml).toContain("npm run check:architecture");
    expect(yml).toContain("npm test");
    expect(yml).toContain("cf build --mode staging");
    expect(yml).toContain("cf build --mode production");
  });

  it("limits triggers to step-21-capstone-mcp-app and the workflow file itself", () => {
    expect(yml).toContain('paths: ["step-21-capstone-mcp-app/**", ".github/workflows/step-21-tests.yml"]');
  });
});

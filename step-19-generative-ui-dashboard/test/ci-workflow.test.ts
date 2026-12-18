import { describe, expect, it } from "vitest";
import raw from "../../.github/workflows/step-19-tests.yml?raw";

// Step 19: CI workflow safety checks on .github/workflows/step-19-tests.yml,
// ensuring tag pushes never trigger the suite, the shared neon-test-branches
// concurrency lock is held, only STEP08_* test-branch secrets are read, and
// check:architecture + typecheck + test all run.

const workflow = raw.replace(/\r\n/g, "\n");

const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

describe("step-19 CI workflow (.github/workflows/step-19-tests.yml)", () => {
  it("runs on pushes to any branch (never on tags) and pull requests, for step-19 files only", () => {
    const on = code(workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:")));
    expect(on).toContain('branches: ["**"]');
    expect(on).not.toContain("tags:");
    expect(on.match(/paths: \["step-19-generative-ui-dashboard\/\*\*", "\.github\/workflows\/step-19-tests\.yml"\]/g)).toHaveLength(2);
    expect(code(workflow)).toMatch(/^permissions:\n {2}contents: read$/m);
  });

  it("holds the shared Neon test-branch concurrency lock", () => {
    const yaml = code(workflow);
    expect(yaml).toMatch(/concurrency:\n {2}group: neon-test-branches\n {2}cancel-in-progress: false/);
  });

  it("targets step-19-generative-ui-dashboard, uses only STEP08_* test secrets, and runs check:architecture, typecheck, and test", () => {
    const yaml = code(workflow);
    expect(yaml).toContain("working-directory: step-19-generative-ui-dashboard");
    expect(yaml).toContain("cache-dependency-path: step-19-generative-ui-dashboard/package-lock.json");
    expect(yaml).toContain("secrets.STEP08_TEST_DATABASE_URL");
    expect(yaml).toContain("secrets.STEP08_TEST_ENTERPRISE_DATABASE_URL");
    expect(yaml).not.toMatch(/CLOUDFLARE_API_TOKEN|BETTER_AUTH_SECRET|CONFIRM_SECRET|--secrets-file/);
    for (const command of ["npm ci", "npm run check:architecture", "npm run typecheck", "npm test"]) {
      expect(yaml).toContain(`run: ${command}`);
    }
  });
});

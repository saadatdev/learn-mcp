import { describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "../environments";
import raw from "../../.github/workflows/step-18-tests.yml?raw";

// Step 18: the CI/CD pipeline's safety rules, checked on the workflow file
// itself, so an edit that weakens one (deploying without the tests, holding
// the test-branch lock during a release, putting an app secret into CI) fails
// a test before it is merged. Read as text, job by job: no YAML library.

/** The workflow text, with Windows line endings (a checkout with autocrlf) made plain. */
const workflow = raw.replace(/\r\n/g, "\n");

/** The lines of one job (from `  <name>:` to the next job), as text. */
function job(name: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) throw new Error(`No job ${name} in the workflow`);
  const end = lines.findIndex((line, i) => i > start && /^ {2}[a-z][a-z0-9-]*:$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

/** Only the YAML, without comment lines, so a comment can't satisfy a check. */
const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

describe("when it runs", () => {
  it("runs on pushes to any branch (never on tags) and pull requests, for this step's files only", () => {
    const on = code(workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:")));
    expect(on).toContain('branches: ["**"]');
    expect(on).not.toContain("tags:");
    expect(on.match(/paths: \["step-18-deploy-and-test\/\*\*", "\.github\/workflows\/step-18-tests\.yml"\]/g)).toHaveLength(2);
    expect(code(workflow)).toMatch(/^permissions:\n {2}contents: read$/m);
  });
});

describe("the test job", () => {
  const test = code(job("test"));

  it("holds the shared Neon test-branch lock, and is the only job that does", () => {
    expect(test).toMatch(/concurrency:\n\s+group: neon-test-branches\n\s+cancel-in-progress: false/);
    expect(code(workflow).match(/neon-test-branches/g)).toHaveLength(1);
  });

  it("reads only step 08's test-branch secrets, and runs typecheck, the architecture check and the tests", () => {
    expect(test).toContain("secrets.STEP08_TEST_DATABASE_URL");
    expect(test).toContain("secrets.STEP08_TEST_ENTERPRISE_DATABASE_URL");
    expect(test).not.toContain("CLOUDFLARE_API_TOKEN");
    for (const command of ["npm ci", "npm run typecheck", "npm run check:architecture", "npm test"]) expect(test).toContain(`run: ${command}`);
    expect(test).toContain("npx cf build --mode staging && npx cf deploy --prebuilt --dry-run");
    expect(test).toContain("npx cf build --mode production && npx cf deploy --prebuilt --dry-run");
  });
});

describe("the deploy jobs", () => {
  const check = code(job("deploy-check"));
  const staging = code(job("deploy-staging"));
  const production = code(job("deploy-production"));

  it("deploy only after the tests pass, staging before production, and only from main", () => {
    expect(check).toContain("needs: test");
    expect(check).toContain("if: github.ref == 'refs/heads/main'");
    expect(staging).toContain("needs: deploy-check");
    expect(production).toContain("needs: deploy-staging");
    expect(workflow.indexOf("  deploy-staging:")).toBeLessThan(workflow.indexOf("  deploy-production:"));
  });

  it("are skipped cleanly, not failed, when CLOUDFLARE_API_TOKEN isn't set", () => {
    expect(check).toMatch(/if \[ -n "\$CLOUDFLARE_API_TOKEN" \] && \[ -n "\$CLOUDFLARE_ACCOUNT_ID" \]; then\n\s+echo "enabled=true"/);
    expect(check).toContain('echo "enabled=false"');
    expect(check).not.toContain("exit 1");
    expect(staging).toContain("if: needs.deploy-check.outputs.enabled == 'true'");
  });

  it("migrate D1 first, build each environment once, deploy that build, then smoke-test it", () => {
    for (const [text, name] of [
      [staging, "staging"],
      [production, "production"],
    ] as const) {
      const steps = [`npm run auth:migrate:${name}`, `npm run build:${name}`, "npx cf deploy --prebuilt", `npm run smoke -- ${name}`];
      const positions = steps.map((step) => text.indexOf(step));
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    }
  });

  it("gate production on staging's eval, which skips with a notice when its secrets are missing", () => {
    expect(staging).toContain('npm run evals -- --min-pass-rate "$MIN_PASS_RATE"');
    expect(staging).toContain(`EVAL_MCP_URL: ${ENVIRONMENTS.staging.origin}/mcp`);
    expect(staging.indexOf("npm run smoke -- staging")).toBeLessThan(staging.indexOf("npm run evals"));
  });

  it("put each job in its own environment (production can require approval), with that environment's URL", () => {
    expect(staging).toMatch(new RegExp(`environment:\\n\\s+name: staging\\n\\s+url: ${ENVIRONMENTS.staging.origin}/mcp`));
    expect(production).toMatch(new RegExp(`environment:\\n\\s+name: production\\n\\s+url: ${ENVIRONMENTS.production.origin}/mcp`));
  });

  it("never hold the app's secrets: no --secrets-file and no BETTER_AUTH_SECRET or CONFIRM_SECRET in CI", () => {
    const yaml = code(workflow);
    expect(yaml).not.toContain("--secrets-file");
    expect(yaml).not.toMatch(/BETTER_AUTH_SECRET|CONFIRM_SECRET/);
  });
});

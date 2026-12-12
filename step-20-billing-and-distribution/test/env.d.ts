// Bindings that exist only in tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The test branch as the OWNER role: for setting up rows and checking roles, never for tools. */
    TEST_OWNER_DATABASE_URL: string;
    /** The dedicated (enterprise) test branch as the OWNER: for setup and checks only. */
    TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
  }
}

// Step 18: Vite's ?raw imports give a file's text (test/ci-workflow.test.ts reads the CI workflow).
declare module "*?raw" {
  const content: string;
  export default content;
}

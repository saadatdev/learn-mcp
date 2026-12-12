import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Runs before each test file: create Better Auth's tables in the test copy of
// the auth database. Already-applied migrations are skipped, so this is safe
// to run repeatedly.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

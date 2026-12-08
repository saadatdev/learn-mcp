import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { Identity } from "../auth/identity";

// The one module in the Worker that talks to Neon Postgres. Tools never import
// pg themselves: they call readForCompany() below, which decides how to
// connect, which company the query is for, and that it can't write.
//
// Why pg (node-postgres): it speaks Postgres's normal protocol over TCP, which
// Workers support (pg switches to pg-cloudflare and cloudflare:sockets on its
// own). It is also the driver Hyperdrive expects, so step 6 changes only where
// the connection string comes from, not a single query.
//
// One connection per call, never a pool kept between requests: a Worker can't
// reuse a socket across requests, and nothing may live in memory between
// them. Until Hyperdrive arrives in step 6, the deployed Worker uses Neon's
// pooled connection string, so opening a connection per call stays cheap.

/** Give up on connecting after this long, so a tool call can't hang. */
const CONNECT_TIMEOUT_MS = 5_000;
/**
 * Postgres cancels any single statement that runs longer than this. Set inside
 * each transaction with SET LOCAL, not as a connection option: Neon's proxy
 * (like a pooler) drops startup options, so pg's statement_timeout setting
 * silently does nothing there. The test in test/db.test.ts caught exactly that.
 */
const STATEMENT_TIMEOUT = "5s";

/**
 * A new, unconnected client with an error listener attached.
 *
 * pg emits "error" on the client when the connection drops while idle (Neon
 * scaling to zero, a network blip). With no listener, Node-style emitters
 * throw that as an unhandled error and the request crashes. With one, it is
 * logged and the call that needed the connection fails with a normal error.
 */
export function newClient(connectionString: string): Client {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    // Shows up in Neon's monitoring, so you can tell this server's connections apart.
    application_name: "learn-mcp-step-06",
  });
  client.on("error", (error: Error & { code?: string }) => {
    // The message only: never the connection string, which holds the password.
    console.error(JSON.stringify({ event: "db_connection_error", message: error.message, code: error.code }));
  });
  return client;
}

/**
 * Connect, run `work` inside a READ ONLY transaction, then always disconnect.
 *
 * READ ONLY makes Postgres itself refuse any INSERT, UPDATE, DELETE or schema
 * change, so even a wrong query in a read-only tool can't change data. Step 5
 * connects as the database owner; step 6 adds a role with fewer rights.
 */
export async function withReadOnlyTransaction<T>(
  work: (client: Client) => Promise<T>,
  connectionString: string = env.DATABASE_URL,
): Promise<T> {
  const client = newClient(connectionString);
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION READ ONLY");
    // LOCAL: lasts until this transaction ends, so it is safe behind a pooler too.
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    try {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Leave the connection clean; the original error is the one that matters.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Run a query for the caller's company. The company is always parameter $1,
 * so a query's own parameters start at $2:
 *
 *   query("SELECT ... FROM orders WHERE org_id = $1 AND ordered_at >= $2", [from])
 *
 * Until step 6 adds row-level security, that `org_id = $1` in every query is
 * the only thing keeping one company's rows from another, so the company never
 * comes from tool input: only from the verified token (identity.orgId).
 */
export type CompanyQuery = <Row extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]) => Promise<Row[]>;

/** Run read-only queries for one company, on one connection, in one transaction. */
export function readForCompany<T>(
  identity: Pick<Identity, "orgId">,
  work: (query: CompanyQuery) => Promise<T>,
  connectionString?: string,
): Promise<T> {
  return withReadOnlyTransaction(
    (client) => work(async (sql, params = []) => (await client.query(sql, [identity.orgId, ...params])).rows),
    connectionString,
  );
}

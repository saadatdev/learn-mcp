import { Client, type QueryResultRow } from "pg";
import { log } from "../observability/log";
import { inSpan, tenantAttributes } from "../observability/trace";
import { TENANT_ID, type TenantContext } from "../tenant/context";
import { connectionStringFor, everyDatabase } from "./router";

// The one module in the Worker that talks to Neon Postgres. Tools never import
// pg themselves: they call forTenant() below, which decides how to connect,
// which company the work is for, and whether it may write.
//
// How the Worker reaches Neon (step 6), and which database (step 7):
//
//   Worker ──pg──> Hyperdrive ──pooled──> the company's database, as mcp_connector
//
// Which Hyperdrive, and so which database, is the tenant router's decision
// (src/db/router.ts): the shared step-20 branch for shared-tier companies, or
// an enterprise company's own database. forTenant() asks the router; the
// tools calling forTenant() never know which one they got.
//
// Hyperdrive keeps a pool of warm connections to Neon close to the database, so
// opening "a connection" from the Worker costs a hop to Cloudflare's edge, not a
// fresh TLS handshake and login across the world. The Worker still makes a new
// Client for every call and closes it afterwards: a Worker can't keep sockets
// between requests, and nothing may live in memory between them.
//
// Pooling changes one important thing. The connection a call gets may have
// served another company a moment ago, and will serve another one next. So
// nothing may be left on the connection: the company is set with
// set_config(..., true), which lasts only until this transaction ends.
//
// Locally (`npm run dev`) and in the tests, the same binding points straight at
// a Neon branch instead (see scripts/dev.ts and vitest.config.ts).

/** Give up on connecting after this long, so a tool call can't hang. */
const CONNECT_TIMEOUT_MS = 5_000;
/**
 * Postgres cancels any single statement that runs longer than this. Set inside
 * each transaction with SET LOCAL, not as a connection option: poolers (Neon's
 * and Hyperdrive's) drop startup options, so pg's statement_timeout setting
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
    // Shows up in Neon's monitoring when connecting directly (local dev, tests).
    application_name: "learn-mcp-step-20",
  });
  client.on("error", (error: Error & { code?: string }) => {
    // The message only: never the connection string, which holds the password.
    log.error({ event: "db_connection_error", message: error.message, code: error.code });
  });
  return client;
}

/**
 * Run a query for the caller's company. The company is always parameter $1,
 * so a query's own parameters start at $2:
 *
 *   query("SELECT ... FROM orders o WHERE o.org_id = $1 AND o.order_date >= $2", [from])
 *
 * The same company is also set as app.tenant_id for the transaction, which is
 * what row-level security reads. Both come from the verified token only, never
 * from tool input: the explicit filter keeps each query honest (and is what
 * test/sales-sql.test.ts checks for), and row-level security catches the query
 * that forgets it.
 */
export type TenantQuery = <Row extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]) => Promise<Row[]>;

/**
 * Read Postgres's own catalog (pg_catalog, information_schema): the shape of
 * the schema, which is the same for every company. Never business tables:
 * those go through TenantQuery, so the company is always bound.
 */
export type CatalogQuery = <Row extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]) => Promise<Row[]>;

/**
 * What forTenant needs to know about the company: who it is (for the policy
 * and $1) and where its data lives (for the router). Tools pass their whole
 * tenant context and never look at the routing fields themselves.
 */
export type TenantRoute = Pick<TenantContext, "orgId" | "tier" | "database"> & Partial<Pick<TenantContext, "requestId">>;

export type TenantOptions = {
  /** Allow INSERTs (create_order). Without it the transaction is READ ONLY. */
  write?: boolean;
  /** Tests only: connect somewhere other than the router's choice. */
  connectionString?: string;
};

/**
 * Do one tool call's database work for one company, in one transaction:
 *
 *  1. connect to the company's database, chosen by the tenant router (through
 *     Hyperdrive when deployed);
 *  2. BEGIN, READ ONLY unless `write` is set, so a read tool can't change data;
 *  3. SET LOCAL statement_timeout, so no query runs away;
 *  4. set_config('app.tenant_id', <company>, true): the third argument makes it
 *     transaction-local, so it ends at COMMIT or ROLLBACK and the pooled
 *     connection goes back clean;
 *  5. run `work`, then COMMIT (or ROLLBACK if it throws), then disconnect.
 */
export async function forTenant<T>(
  tenant: TenantRoute,
  work: (query: TenantQuery, catalog: CatalogQuery) => Promise<T>,
  { write = false, connectionString }: TenantOptions = {},
): Promise<T> {
  // Fail closed before touching the database.
  if (!TENANT_ID.test(tenant.orgId)) throw new Error("forTenant needs the company from the verified token.");
  connectionString ??= connectionStringFor({ requestId: "none", ...tenant });
  const target = connectionString;

  // Step 17: one span for the whole transaction, with the time spent getting
  // a connection (db.connect) and each statement (db.query) as children, so a
  // slow call shows whether it waited for Neon or for a query (README
  // question 10). Attributes are names and counts only: never SQL parameters
  // or rows, and never the connection string.
  return inSpan(
    "db.transaction",
    {
      "db.system.name": "postgresql",
      "db.transaction.mode": write ? "read_write" : "read_only",
      // The binding name (HYPERDRIVE, HYPERDRIVE_ENTERPRISE), not a host or a password.
      "stockroom.database": tenant.database,
      ...tenantAttributes(tenant),
    },
    async (span) => {
      let statements = 0;
      const run = async <Row extends QueryResultRow>(client: Client, sql: string, params: unknown[]): Promise<Row[]> => {
        statements += 1;
        return inSpan("db.query", { "db.system.name": "postgresql", "db.operation.name": operationOf(sql) }, async (querySpan) => {
          const { rows } = await client.query<Row>(sql, params);
          querySpan?.setAttribute("db.response.returned_rows", rows.length);
          return rows;
        });
      };

      const client = newClient(target);
      try {
        await inSpan("db.connect", {}, () => client.connect());
        await client.query(write ? "BEGIN" : "BEGIN TRANSACTION READ ONLY");
        try {
          await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
          // A parameter, never string-built SQL: the company ID can't change the statement.
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);

          const query: TenantQuery = (sql, params = []) => run(client, sql, [tenant.orgId, ...params]);
          const catalog: CatalogQuery = (sql, params = []) => run(client, sql, params);
          const result = await work(query, catalog);

          await client.query("COMMIT");
          span?.setAttributes({ "db.statements": statements, "db.transaction.outcome": "commit" });
          return result;
        } catch (error) {
          // Undo everything this call did; the original error is the one that matters.
          await client.query("ROLLBACK").catch(() => {});
          span?.setAttributes({ "db.statements": statements, "db.transaction.outcome": "rollback" });
          throw error;
        }
      } finally {
        await client.end().catch(() => {});
      }
    },
  );
}

/** The statement's first keyword (SELECT, INSERT, WITH, ...), for a span: what kind of query, never its text. */
export function operationOf(sql: string): string {
  const keyword = /^\s*(?:--[^\n]*\n\s*)*([A-Za-z]+)/.exec(sql)?.[1];
  return keyword ? keyword.toUpperCase() : "UNKNOWN";
}

// ---------------------------------------------------------------- step 20: the webhook's one lookup

/** A Stripe Checkout session (cs_...) or subscription (sub_...) ID, as the lookup accepts it. */
const STRIPE_REF = /^(cs|sub)_[A-Za-z0-9_]{1,250}$/;

/** Where a Stripe ID was recorded: the company, and the database that holds the record. */
export type BillingMatch = { orgId: string; database: string; tier: TenantContext["tier"] };

/**
 * Step 20: which company recorded this Stripe Checkout session or
 * subscription? The webhook's ONE narrow lookup (README prompt 3).
 *
 * A Stripe webhook arrives with no signed-in user, so no company can be set,
 * and forced row-level security hides every billing row. This opens, in each
 * database the router knows, a READ ONLY transaction that sets
 * app.billing_lookup to the one ID (never app.tenant_id). Migration 0016's
 * stripe_lookup policy then shows only the rows that recorded exactly that ID,
 * and the query reads only their org_id. The caller then sets the tenant the
 * normal way, with forTenant, before it changes anything.
 *
 * Returns every match: the caller must refuse anything but exactly one.
 */
export async function lookupBillingCompany(stripeRef: string): Promise<BillingMatch[]> {
  if (!STRIPE_REF.test(stripeRef)) return [];
  const matches: BillingMatch[] = [];
  for (const { database, tier, connectionString } of everyDatabase()) {
    const client = newClient(connectionString);
    try {
      await client.connect();
      await client.query("BEGIN TRANSACTION READ ONLY");
      try {
        await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
        await client.query("SELECT set_config('app.billing_lookup', $1, true)", [stripeRef]);
        const { rows } = await client.query<{ org_id: string }>(
          `SELECT DISTINCT s.org_id
             FROM public.billing_checkout_sessions AS s
            WHERE s.session_id = $1 OR s.stripe_subscription_id = $1`,
          [stripeRef],
        );
        for (const row of rows) if (TENANT_ID.test(row.org_id)) matches.push({ orgId: row.org_id, database, tier });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    } finally {
      await client.end().catch(() => {});
    }
  }
  return matches;
}

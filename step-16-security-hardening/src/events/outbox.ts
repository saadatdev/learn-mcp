import type { z } from "zod";
import type { TenantQuery } from "../db/client";
import {
  type EventName,
  ORDER_CREATED,
  type OrderCreatedData,
  PAYLOADS,
  RETENTION_DAYS,
  THRESHOLD_REACHED,
  type ThresholdReachedData,
} from "./catalog";

// Step 15: the outbox (db/migrations/0015_events.sql). Writes happen inside the
// transaction of the change that caused them (createOrder); reads serve
// events/poll, list_recent_events and the EventHub relay. Every statement runs
// through a TenantQuery, so $1 is always the company from the verified token
// and row-level security confines it to that company's rows.

/**
 * Taken before an event's seq is drawn and held until COMMIT (transaction-level),
 * so one company's events become visible in seq order. See the migration.
 */
const LOCK_EVENTS_SQL = `SELECT pg_advisory_xact_lock(hashtext('events:' || $1::text))`;

/** $2 event_id, $3 name, $4 data, $5 dedupe_key, $6 user_id, $7 request_id. Nothing if the dedupe key was already used. */
const INSERT_EVENT_SQL = `
  INSERT INTO events (org_id, event_id, name, data, dedupe_key, user_id, request_id)
  VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
  ON CONFLICT (org_id, dedupe_key) DO NOTHING
  RETURNING seq::text AS seq`;

/** A month's sales: $2 the first day of the month. */
const MONTH_SALES_SQL = `
  SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(14,2)::text AS total
    FROM orders AS o
    JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
   WHERE o.org_id = $1
     AND o.order_date >= $2::date
     AND o.order_date < ($2::date + interval '1 month')`;

/** The company's monthly revenue target (step 10's playbook), or no row. */
const TARGET_SQL = `
  SELECT p.monthly_revenue_target::text AS target
    FROM company_playbooks AS p
   WHERE p.org_id = $1 AND p.monthly_revenue_target IS NOT NULL`;

/** Who caused the events, for the envelope stored with each one. */
export type EventSource = { userId?: string; requestId?: string };

async function insertEvent<N extends EventName>(
  query: TenantQuery,
  name: N,
  data: z.infer<(typeof PAYLOADS)[N]>,
  source: EventSource,
  dedupeKey: string | null = null,
): Promise<string | null> {
  // Checked against the event's own schema before it is stored: a payload
  // that doesn't match its documented shape is a bug, and throwing here
  // rolls back the order with it.
  const checked = PAYLOADS[name].parse(data);
  await query(LOCK_EVENTS_SQL);
  const [row] = await query<{ seq: string }>(INSERT_EVENT_SQL, [
    crypto.randomUUID(),
    name,
    JSON.stringify(checked),
    dedupeKey,
    source.userId ?? null,
    source.requestId ?? null,
  ]);
  return row?.seq ?? null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Write the events for one new order, in the order's own transaction:
 * order.created always, and sales.threshold_reached if this order took its
 * month's sales from below the company's target to at or above it. Returns how
 * many events were written.
 */
export async function emitOrderEvents(
  query: TenantQuery,
  order: { orderNo: string; orderDate: string; customerName: string; total: number; lines: number },
  source: EventSource,
): Promise<number> {
  const created: OrderCreatedData = {
    orderNo: order.orderNo,
    orderDate: order.orderDate,
    customerName: order.customerName.slice(0, 200),
    total: round2(order.total),
    lines: order.lines,
  };
  let written = (await insertEvent(query, ORDER_CREATED, created, source)) ? 1 : 0;

  const [target] = await query<{ target: string }>(TARGET_SQL);
  const threshold = target ? Number(target.target) : 0;
  if (threshold > 0) {
    const month = order.orderDate.slice(0, 7);
    // This order is already inserted, so the sum includes it. Orders of one
    // company are serialized by createOrder's lock, so "before" is exact.
    const [sales] = await query<{ total: string }>(MONTH_SALES_SQL, [`${month}-01`]);
    const after = Number(sales?.total ?? 0);
    const before = round2(after - order.total);
    if (before < threshold && after >= threshold) {
      const reached: ThresholdReachedData = { month, total: round2(after), threshold, orderNo: order.orderNo };
      // At most once per month and target: if the target changes, the new one can fire too.
      const seq = await insertEvent(query, THRESHOLD_REACHED, reached, source, `${THRESHOLD_REACHED}:${month}:${threshold}`);
      if (seq) written += 1;
    }
  }
  return written;
}

// ---------------------------------------------------------------- reads

/** One event as every delivery mode sends it (the extension's EventOccurrence, without a cursor). */
export type Occurrence = { eventId: string; name: EventName; timestamp: string; data: Record<string, unknown> };
export type StoredEvent = Occurrence & { seq: string };

type EventRow = { seq: string; event_id: string; name: EventName; occurred_at: string; data: Record<string, unknown> };

const EVENT_COLUMNS = `e.seq::text AS seq, e.event_id::text AS event_id, e.name,
  to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at, e.data`;

const toEvent = (row: EventRow): StoredEvent => ({
  seq: row.seq,
  eventId: row.event_id,
  name: row.name,
  timestamp: row.occurred_at,
  data: row.data,
});

/**
 * One poll's read, in ONE statement (one snapshot): the company's head
 * position, whether anything after the cursor is too old to replay, and up to
 * $5 + 1 events after the cursor that are not. $2 name, $3 cursor seq,
 * $4 the replay floor (a timestamp), $5 the batch size.
 */
const POLL_SQL = `
  WITH head AS (SELECT coalesce(max(h.seq), 0)::text AS head FROM events AS h WHERE h.org_id = $1),
       skipped AS (
         SELECT EXISTS (
           SELECT 1 FROM events AS s
            WHERE s.org_id = $1 AND s.name = $2 AND s.seq > $3::bigint AND s.occurred_at < $4::timestamptz
         ) AS skipped)
  SELECT head.head, skipped.skipped, page.*
    FROM head CROSS JOIN skipped
    LEFT JOIN LATERAL (
      SELECT ${EVENT_COLUMNS}
        FROM events AS e
       WHERE e.org_id = $1 AND e.name = $2 AND e.seq > $3::bigint AND e.occurred_at >= $4::timestamptz
       ORDER BY e.seq
       LIMIT $5
    ) AS page ON true`;

/** The company's current head position (for a poll that starts from now). */
const HEAD_SQL = `SELECT coalesce(max(e.seq), 0)::text AS head FROM events AS e WHERE e.org_id = $1`;

export type PollRead = { events: StoredEvent[]; head: string; skipped: boolean; hasMore: boolean };

/**
 * Events of one type after `afterSeq`, oldest first, at most `limit`.
 * `maxAgeMs` (from the client) and RETENTION_DAYS both set a floor; events
 * older than it are skipped, and `skipped` says so (the reply's truncated).
 */
export async function readAfter(
  query: TenantQuery,
  name: EventName,
  afterSeq: bigint,
  limit: number,
  { maxAgeMs, now = Date.now() }: { maxAgeMs?: number; now?: number } = {},
): Promise<PollRead> {
  const retentionFloor = now - RETENTION_DAYS * 86_400_000;
  const floor = maxAgeMs === undefined ? retentionFloor : Math.max(retentionFloor, now - maxAgeMs);
  const rows = await query<EventRow & { head: string; skipped: boolean }>(POLL_SQL, [
    name,
    afterSeq.toString(),
    new Date(floor).toISOString(),
    limit + 1,
  ]);
  const head = rows[0]?.head ?? "0";
  const skipped = rows[0]?.skipped ?? false;
  const events = rows.filter((row) => row.seq !== null).map(toEvent);
  return { events: events.slice(0, limit), head, skipped, hasMore: events.length > limit };
}

export async function headPosition(query: TenantQuery): Promise<string> {
  const [row] = await query<{ head: string }>(HEAD_SQL);
  return row?.head ?? "0";
}

/**
 * The newest events, newest first: $2 the event types the caller may see,
 * $3 before seq or NULL, $4 limit. The types are filtered here, before the
 * LIMIT, so a page is never cut short by events the caller can't see.
 */
const RECENT_SQL = `
  SELECT ${EVENT_COLUMNS}
    FROM events AS e
   WHERE e.org_id = $1
     AND e.name = ANY($2::text[])
     AND ($3::bigint IS NULL OR e.seq < $3::bigint)
     AND e.occurred_at >= now() - make_interval(days => ${RETENTION_DAYS})
   ORDER BY e.seq DESC
   LIMIT $4`;

export async function readRecent(query: TenantQuery, names: readonly EventName[], beforeSeq: bigint | null, limit: number): Promise<StoredEvent[]> {
  if (names.length === 0) return [];
  const rows = await query<EventRow>(RECENT_SQL, [[...names], beforeSeq?.toString() ?? null, limit]);
  return rows.map(toEvent);
}

/**
 * Events for the relay, in ONE statement (one snapshot): the company's head
 * position, and every type after $2, oldest first, at most $3. The head lets
 * the relay notice a position ahead of this database (the company moved to
 * another one), which would otherwise read nothing, forever.
 */
const RELAY_SQL = `
  WITH head AS (SELECT coalesce(max(h.seq), 0)::text AS head FROM events AS h WHERE h.org_id = $1)
  SELECT head.head, page.*
    FROM head
    LEFT JOIN LATERAL (
      SELECT ${EVENT_COLUMNS}
        FROM events AS e
       WHERE e.org_id = $1 AND e.seq > $2::bigint
         AND e.occurred_at >= now() - make_interval(days => ${RETENTION_DAYS})
       ORDER BY e.seq
       LIMIT $3
    ) AS page ON true`;

export type RelayRead = { head: string; events: StoredEvent[] };

export async function readForRelay(query: TenantQuery, afterSeq: string, limit: number): Promise<RelayRead> {
  const rows = await query<EventRow & { head: string }>(RELAY_SQL, [afterSeq, limit]);
  return { head: rows[0]?.head ?? "0", events: rows.filter((row) => row.seq !== null).map(toEvent) };
}

/** One event by position, for a webhook delivery. */
const ONE_SQL = `SELECT ${EVENT_COLUMNS} FROM events AS e WHERE e.org_id = $1 AND e.seq = $2::bigint`;

export async function readOne(query: TenantQuery, seq: string): Promise<StoredEvent | null> {
  const [row] = await query<EventRow>(ONE_SQL, [seq]);
  return row ? toEvent(row) : null;
}

/** The wire shape: no seq (it is internal; clients get positions only as cursors). */
export function occurrence({ seq: _seq, ...event }: StoredEvent): Occurrence {
  return event;
}

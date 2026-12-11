import { useEffect, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import {
  type ListOrdersOutput,
  type OrderDetail,
  type OrderSummary,
  listOrdersOutputSchema,
  orderDetailSchema,
} from "../src/contracts/orders";
import { count, money } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// OrdersTable: the screen for list_orders. It shows the page of orders the
// model asked for, and calls back to the server (through the host) for:
//  - the next page: list_orders again, with the same filters and the cursor;
//  - one order's lines: get_order with its number.
// Both are ordinary tool calls with the user's own token, so the server checks
// the company again for each one. No company or user ID is ever sent.

type Details = { status: "loading" } | { status: "ready"; order: OrderDetail } | { status: "error"; message: string };

/** The filters the model used, as list_orders arguments (nulls left out). */
function filterArguments(filters: ListOrdersOutput["filters"]): Record<string, string> {
  return Object.fromEntries(Object.entries(filters).filter((entry): entry is [string, string] => entry[1] !== null));
}

function FilterChips({ filters }: { filters: ListOrdersOutput["filters"] }) {
  const chips = [
    filters.from && filters.to ? `${filters.from} to ${filters.to}` : filters.from ? `From ${filters.from}` : filters.to ? `Up to ${filters.to}` : null,
    filters.customer ? `Customer: “${filters.customer}”` : null,
    filters.product ? `Product: “${filters.product}”` : null,
  ].filter((chip): chip is string => chip !== null);
  if (chips.length === 0) return null;
  return (
    <ul className="chips" aria-label="Filters">
      {chips.map((chip) => (
        <li className="chip" key={chip}>
          {chip}
        </li>
      ))}
    </ul>
  );
}

function OrderLines({ details, locale }: { details: Details; locale: string }) {
  if (details.status === "loading") return <span role="status">Loading the order's lines…</span>;
  if (details.status === "error") return <span role="alert">{details.message}</span>;
  return (
    <ul className="lines" aria-label={`Lines of ${details.order.order_no}`}>
      {details.order.lines.map((line) => (
        <li key={line.product}>
          <span>
            {count(line.quantity, locale)} × {line.product} <span className="muted">at {money(line.unit_price, locale)}</span>
          </span>
          <span className="num">{money(line.line_total, locale)}</span>
        </li>
      ))}
    </ul>
  );
}

function Table({ app, first, locale }: { app: App | null; first: ListOrdersOutput; locale: string }) {
  const [orders, setOrders] = useState<OrderSummary[]>(first.orders);
  const [cursor, setCursor] = useState<string | null>(first.nextCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, Details>>({});

  // A new result from the model replaces whatever was loaded before.
  useEffect(() => {
    setOrders(first.orders);
    setCursor(first.nextCursor);
    setOpen({});
    setMoreError(null);
  }, [first]);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoadingMore(true);
    setMoreError(null);
    const pageSize = Math.min(50, Math.max(1, first.orders.length));
    const next = await callTool(app, "list_orders", { ...filterArguments(first.filters), limit: pageSize, cursor }, listOrdersOutputSchema);
    setLoadingMore(false);
    if (next.status !== "ready") {
      setMoreError(next.status === "error" ? next.message : "The request was cancelled.");
      return;
    }
    setOrders((shown) => [...shown, ...next.data.orders]);
    setCursor(next.data.nextCursor);
  }

  async function toggle(orderNo: string) {
    if (open[orderNo]) {
      setOpen(({ [orderNo]: _closed, ...rest }) => rest);
      return;
    }
    if (!app) return;
    setOpen((now) => ({ ...now, [orderNo]: { status: "loading" } }));
    const result = await callTool(app, "get_order", { orderNo }, orderDetailSchema);
    setOpen((now) => ({
      ...now,
      [orderNo]: result.status === "ready" ? { status: "ready", order: result.data } : { status: "error", message: result.status === "error" ? result.message : "Cancelled." },
    }));
  }

  if (!first.companyHasSalesData) {
    return <p className="empty">Your company has no orders yet.</p>;
  }

  return (
    <>
      <p className="sub">
        {count(first.matching.orders, locale)} matching order{first.matching.orders === 1 ? "" : "s"} worth{" "}
        {money(first.matching.revenue, locale)} · showing {count(orders.length, locale)}
      </p>
      <FilterChips filters={first.filters} />
      {orders.length === 0 ? (
        <p className="empty">No orders match these filters.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="muted" style={{ position: "absolute", left: -9999 }}>
              Orders, newest first
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Lines
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => {
                const details = open[order.order_no];
                return [
                  <tr key={order.order_no}>
                    <td>
                      <button
                        type="button"
                        className="link"
                        aria-expanded={details !== undefined}
                        onClick={() => void toggle(order.order_no)}
                        title="Show this order's lines"
                      >
                        {order.order_no}
                      </button>
                    </td>
                    <td className="num" style={{ textAlign: "left" }}>
                      {order.order_date}
                    </td>
                    <td>
                      {order.customer} <span className="muted">· {order.city}</span>
                    </td>
                    <td className="num">{count(order.lines, locale)}</td>
                    <td className="num">{money(order.total, locale)}</td>
                  </tr>,
                  details ? (
                    <tr className="detail" key={`${order.order_no}-lines`}>
                      <td colSpan={5}>
                        <OrderLines details={details} locale={locale} />
                      </td>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
      {moreError ? (
        <p className="note error" role="alert">
          {moreError}
        </p>
      ) : null}
      {cursor ? (
        <div className="actions">
          <button type="button" onClick={() => void loadMore()} disabled={loadingMore || !app}>
            {loadingMore ? "Loading…" : "Show more orders"}
          </button>
        </div>
      ) : orders.length > 0 ? (
        <p className="muted" style={{ marginTop: 8 }}>
          That's every matching order.
        </p>
      ) : null}
    </>
  );
}

function OrdersTable() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom orders table", listOrdersOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Orders</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Loading your orders…">
        {(data) => <Table app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<OrdersTable />);

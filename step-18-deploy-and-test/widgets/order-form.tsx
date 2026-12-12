import { type FormEvent, useEffect, useMemo, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { MAX_LINES, MAX_QUANTITY, type OrderFormOutput, orderFormOutputSchema } from "../src/contracts/order-form";
import { type OrderDetail, orderDetailSchema } from "../src/contracts/orders";
import { count, money } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// OrderForm: the screen for open_order_form. The user picks a customer,
// products and quantities from their own company's lists, and the form saves
// the order by calling create_order through the host:
//
//   button ──app.callServerTool("create_order", {customerEmail, orderDate, lines})
//          ──► host ──tools/call with the user's token──► /mcp
//
// The server treats that call exactly like one from the model: it checks the
// token and the user's current membership (protectMcp), re-checks that their
// role may create orders right before writing, prices every line from the
// catalog, and only ever sees the caller's own company (forTenant). The form
// sends no prices, no company and no user.
//
// Clicking "Create order" is the user's confirmation. The button is disabled
// while saving, and the form is replaced by the result afterwards, so one
// click can't make two orders.

type Line = { id: number; product: string; quantity: string };

type Saving = { status: "idle" } | { status: "saving" } | { status: "error"; message: string } | { status: "saved"; order: OrderDetail };

let nextLineId = 1;
const newLine = (product = "", quantity = "1"): Line => ({ id: nextLineId++, product, quantity });

function initialLines(data: OrderFormOutput): Line[] {
  const lines = data.prefill.lines.map((line) => newLine(line.product, String(line.quantity)));
  return lines.length ? lines : [newLine()];
}

/** Problems the user can fix before anything is sent. The server checks everything again. */
function problems(customerEmail: string, lines: Line[]): string[] {
  const found: string[] = [];
  if (!customerEmail) found.push("Choose a customer.");
  const chosen = lines.filter((line) => line.product);
  if (chosen.length === 0) found.push("Add at least one product.");
  const names = new Set<string>();
  for (const line of chosen) {
    if (names.has(line.product)) found.push(`“${line.product}” is on two lines: combine them.`);
    names.add(line.product);
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      found.push(`The quantity for “${line.product}” must be a whole number from 1 to ${count(MAX_QUANTITY, "en-US")}.`);
    }
  }
  return found;
}

function Saved({ order, locale, onAgain }: { order: OrderDetail; locale: string; onAgain: () => void }) {
  return (
    <div>
      <p className="note success" role="status">
        Saved as <strong>{order.order_no}</strong> for {order.customer.name} ({order.customer.city}), dated {order.order_date}.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Qty</th>
              <th scope="col" className="num">Price</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((line) => (
              <tr key={line.product}>
                <td>{line.product}</td>
                <td className="num">{count(line.quantity, locale)}</td>
                <td className="num">{money(line.unit_price, locale)}</td>
                <td className="num">{money(line.line_total, locale)}</td>
              </tr>
            ))}
            <tr>
              <th scope="row" colSpan={3} style={{ textAlign: "right" }}>
                Order total
              </th>
              <td className="num">
                <strong>{money(order.total, locale)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="actions">
        <button type="button" onClick={onAgain}>
          Start another order
        </button>
      </div>
    </div>
  );
}

function Form({ app, data, locale }: { app: App | null; data: OrderFormOutput; locale: string }) {
  const [customerEmail, setCustomerEmail] = useState(data.prefill.customerEmail ?? "");
  const [orderDate, setOrderDate] = useState(data.prefill.orderDate ?? data.dates.today);
  const [lines, setLines] = useState<Line[]>(() => initialLines(data));
  const [saving, setSaving] = useState<Saving>({ status: "idle" });
  const [shownProblems, setShownProblems] = useState<string[]>([]);

  // A new result from the model (for example a different prefill) starts the form again.
  useEffect(() => {
    setCustomerEmail(data.prefill.customerEmail ?? "");
    setOrderDate(data.prefill.orderDate ?? data.dates.today);
    setLines(initialLines(data));
    setSaving({ status: "idle" });
    setShownProblems([]);
  }, [data]);

  const prices = useMemo(() => new Map(data.products.map((p) => [p.name, p.list_price])), [data.products]);
  const estimate = lines.reduce((sum, line) => sum + (prices.get(line.product) ?? 0) * (Number(line.quantity) || 0), 0);

  function change(id: number, patch: Partial<Line>) {
    setLines((now) => now.map((line) => (line.id === id ? { ...line, ...patch } : line)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || saving.status === "saving") return;
    const found = problems(customerEmail, lines);
    setShownProblems(found);
    if (found.length) return;

    setSaving({ status: "saving" });
    const args = {
      customerEmail,
      orderDate,
      lines: lines.filter((line) => line.product).map((line) => ({ product: line.product, quantity: Number(line.quantity) })),
    };
    const result = await callTool(app, "create_order", args, orderDetailSchema);
    if (result.status !== "ready") {
      setSaving({ status: "error", message: result.status === "error" ? result.message : "The request was cancelled. Nothing was saved." });
      return;
    }
    setSaving({ status: "saved", order: result.data });
    // Tell the model quietly (no new chat message) that the order exists, so it
    // doesn't offer to create it again. Hosts that don't support this just refuse; that's fine.
    const order = result.data;
    app
      .updateModelContext({
        content: [
          {
            type: "text",
            text:
              `The user saved order ${order.order_no} with the order form: ${order.customer.name}, dated ${order.order_date}, ` +
              `${order.lines.length} line(s), total PKR ${order.total}. It is already saved; don't create it again.`,
          },
        ],
      })
      .catch(() => undefined);
  }

  if (saving.status === "saved") {
    return (
      <Saved
        order={saving.order}
        locale={locale}
        onAgain={() => {
          setLines([newLine()]);
          setSaving({ status: "idle" });
        }}
      />
    );
  }

  if (!data.canCreate) {
    return (
      <p className="note warning" role="alert">
        You can't create orders in this company with your current role. Ask a company admin.
      </p>
    );
  }
  if (data.customers.length === 0 || data.products.length === 0) {
    return (
      <p className="empty">
        Your company needs at least one customer and one product before an order can be entered.
      </p>
    );
  }

  const busy = saving.status === "saving";
  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      {data.prefill.unmatched.length ? (
        <p className="note warning" role="status">
          Not found in your company, so left out: {data.prefill.unmatched.join("; ")}.
        </p>
      ) : null}
      <div className="row">
        <div className="field grow">
          <label htmlFor="customer">Customer</label>
          <select id="customer" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} disabled={busy} required>
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name} · {c.city}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="date">Order date</label>
          <input
            id="date"
            type="date"
            value={orderDate}
            min={data.dates.earliest}
            max={data.dates.latest}
            onChange={(e) => setOrderDate(e.target.value)}
            disabled={busy}
          />
        </div>
      </div>
      {data.moreCustomers ? <p className="muted">Only the first {data.customers.length} customers are listed; ask in the chat for others.</p> : null}

      <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, fontSize: 12, marginBottom: 6 }}>Products</legend>
        {lines.map((line, index) => (
          <div className="row field" key={line.id}>
            <div className="grow">
              <label htmlFor={`product-${line.id}`} className="muted" style={{ fontWeight: 400 }}>
                Product {index + 1}
              </label>
              <select
                id={`product-${line.id}`}
                value={line.product}
                onChange={(e) => change(line.id, { product: e.target.value })}
                disabled={busy}
              >
                <option value="">Choose a product…</option>
                {data.products.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} · {money(p.list_price, locale)}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ width: 96 }}>
              <label htmlFor={`quantity-${line.id}`} className="muted" style={{ fontWeight: 400 }}>
                Quantity
              </label>
              <input
                id={`quantity-${line.id}`}
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_QUANTITY}
                step={1}
                value={line.quantity}
                onChange={(e) => change(line.id, { quantity: e.target.value })}
                disabled={busy}
                style={{ width: "100%" }}
              />
            </div>
            <button
              type="button"
              onClick={() => setLines((now) => now.filter((l) => l.id !== line.id))}
              disabled={busy || lines.length === 1}
              aria-label={`Remove product ${index + 1}`}
            >
              Remove
            </button>
          </div>
        ))}
      </fieldset>
      {data.moreProducts ? <p className="muted">Only the first {data.products.length} products are listed; ask in the chat for others.</p> : null}
      <div className="actions">
        <button type="button" onClick={() => setLines((now) => [...now, newLine()])} disabled={busy || lines.length >= MAX_LINES}>
          Add a product
        </button>
        <span className="muted" style={{ marginLeft: "auto" }}>
          Estimate {money(Math.round(estimate * 100) / 100, locale)}{" "}
          <span title="The order uses the catalog price at the moment it is saved.">(today's catalog prices)</span>
        </span>
      </div>

      {shownProblems.length ? (
        <div className="note error" role="alert">
          {shownProblems.map((p) => (
            <div key={p}>{p}</div>
          ))}
        </div>
      ) : null}
      {saving.status === "error" ? (
        <p className="note error" role="alert">
          {saving.message}
        </p>
      ) : null}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !app}>
          {busy ? "Saving…" : "Create order"}
        </button>
        <span className="muted">Saves a new order straight away.</span>
      </div>
    </form>
  );
}

function OrderForm() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom order form", orderFormOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">New order</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Loading your customers and products…">
        {(data) => <Form app={app} data={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<OrderForm />);

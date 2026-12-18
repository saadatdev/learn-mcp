import { useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { type PlanOutput, type UsageLine, planOutputSchema } from "../src/contracts/plan";
import { count } from "./shared/format";
import { Status, mount } from "./shared/status";
import { useToolResult } from "./shared/use-tool-result";

// PlanUsage: the screen for get_my_plan (step 20). It shows the company's plan,
// this month's usage against each limit as a bar, what the plan includes, and,
// for an owner or admin, buttons that open Stripe in the BROWSER:
//
//   widget ──app.openLink({url})──► host ──► the user's browser ──► /billing/checkout ──► Stripe
//
// Payment never happens inside the chat or this iframe: the widget has no form
// and never sees a card. The links are the server's own sealed links (one
// company, one admin, 30 minutes), and the server re-checks the admin's role
// before it creates anything at Stripe. The plan changes only when Stripe's
// signed webhook says so, so after paying the user asks get_my_plan again.

function UsageBar({ line, locale }: { line: UsageLine; locale: string }) {
  const share = line.limit > 0 ? Math.min(1, line.used / line.limit) : 1;
  const tone = share >= 1 ? "var(--sr-danger)" : share >= 0.8 ? "var(--sr-warning)" : "var(--sr-accent)";
  return (
    <li>
      <div className="line">
        <span>{line.label}</span>{" "}
        <span className="num">
          {count(line.used, locale)} of {count(line.limit, locale)}
        </span>
      </div>
      <div
        className="track"
        role="meter"
        aria-label={line.label}
        aria-valuemin={0}
        aria-valuemax={line.limit}
        aria-valuenow={Math.min(line.used, line.limit)}
        aria-valuetext={`${count(line.used, locale)} of ${count(line.limit, locale)} used`}
      >
        <div className="bar" style={{ width: `${Math.round(share * 100)}%`, background: tone }} />
      </div>
      <p className="muted" style={{ margin: "2px 0 10px", fontSize: 12 }}>
        {line.remaining > 0 ? `${count(line.remaining, locale)} left this month` : "Limit reached: calls that need this are refused until the reset."}
      </p>
    </li>
  );
}

function Billing({ app, data }: { app: App | null; data: PlanOutput }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);

  async function open(url: string) {
    if (!app) return;
    setProblem(null);
    try {
      const result = await app.openLink({ url });
      if (result.isError) setProblem("The chat app didn't open the link. Ask in the chat for the upgrade link instead.");
      else setOpened(true);
    } catch {
      setProblem("The chat app didn't open the link. Ask in the chat for the upgrade link instead.");
    }
  }

  const { billing } = data;
  if (!billing.offersUpgrades) return null;
  return (
    <section aria-labelledby="billing-title">
      <h2 id="billing-title" style={{ fontSize: 13, margin: "12px 0 6px" }}>
        {billing.upgrades.length ? "Upgrade" : "Billing"}
      </h2>
      {billing.upgrades.length > 0 && (
        <ul className="lines" style={{ marginBottom: 8 }}>
          {billing.upgrades.map((u) => (
            <li key={u.plan} style={{ alignItems: "center" }}>
              <span>
                <strong>{u.name}</strong> · {u.price}
                <br />
                <span className="muted" style={{ fontSize: 12 }}>
                  {u.summary}
                </span>
              </span>
              {u.url && (
                <button type="button" className="primary" onClick={() => void open(u.url!)}>
                  Upgrade to {u.name} ↗
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {billing.manageUrl && (
        <div className="actions">
          <button type="button" onClick={() => void open(billing.manageUrl!)}>
            Manage billing ↗
          </button>
        </div>
      )}
      {opened && (
        <p className="note info" role="status">
          Stripe opened in your browser. Once you have paid, ask in the chat to check your plan: it changes when Stripe confirms the payment.
        </p>
      )}
      {problem && (
        <p className="note error" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

function Plan({ app, data, locale }: { app: App | null; data: PlanOutput; locale: string }) {
  const status =
    data.plan.status === "past_due" ? (
      <p className="note warning">The last payment failed. Update the card on Stripe's billing page to keep this plan.</p>
    ) : data.plan.status === "canceled" ? (
      <p className="note info">The subscription was cancelled, so the company is back on the free plan.</p>
    ) : null;
  return (
    <>
      <p className="sub">
        {data.company}
        {data.billing.offersUpgrades && (
          <>
            {" "}
            · <strong>{data.plan.name}</strong> {data.plan.price && `(${data.plan.price})`}
          </>
        )}{" "}
        · {data.month}, resets {data.resetsAt.slice(0, 10)}
      </p>
      {status}
      <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
        {data.usage.map((line) => (
          <UsageBar key={line.meter} line={line} locale={locale} />
        ))}
      </ul>
      <ul className="chips" aria-label="What the plan includes">
        <li className="chip">Reports up to {data.features.maxReportMonths} months</li>
        <li className="chip">{data.features.bulkImports ? "Bulk imports" : "No bulk imports"}</li>
      </ul>
      <Billing app={app} data={data} />
      <p className="note info">{data.note}</p>
    </>
  );
}

function PlanUsage() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom plan and usage", planOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Plan and usage</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Loading the plan…">
        {(data) => <Plan app={app} data={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<PlanUsage />);

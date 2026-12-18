import { useState } from "react";
import { type BudgetLine, type BudgetOutput, budgetOutputSchema } from "../src/contracts/budget";
import { DataTable } from "./library/data-table";
import { money, percent } from "./shared/format";
import { Status, mount } from "./shared/status";
import { useToolResult } from "./shared/use-tool-result";

// Budget panel: the screen for budget_check (directors only: a staff member's
// call is refused by the server, so this widget only ever gets an error
// message to show). Each line beside its actuals, with the pace the server
// worked out. The widget never decides "over" or "under" itself: it shows
// the server's paceLabel, and "Can't tell yet" first when there are no actuals.

const KINDS = ["expense", "income"] as const;
const PACE_CLASS: Record<BudgetLine["pace"], string> = {
  over: "note error",
  high: "note warning",
  low: "note info",
  on_track: "",
  cant_tell_yet: "muted",
};

function Budget({ data, locale }: { data: BudgetOutput; locale: string }) {
  const [kind, setKind] = useState<(typeof KINDS)[number]>(data.kind === "income" ? "income" : "expense");
  const m = (n: number | null) => (n === null ? "none entered" : money(n, locale, data.currency));
  const lines = data.lines.filter((l) => l.kind === kind);
  const budgeted = kind === "expense" ? data.totals.expenseBudgeted : data.totals.incomeBudgeted;
  const actual = kind === "expense" ? data.totals.expenseActual : data.totals.incomeActual;
  const cantTell = data.mustSay.filter((n) => n.startsWith("Can't tell yet"));
  return (
    <>
      {cantTell.map((note) => (
        <p className="note warning" role="status" key={note}>
          {note}
        </p>
      ))}
      <p className="sub">
        {data.fiscalYear.label}
        {data.program ? ` · ${data.program}` : ""} · actuals through {data.booksClosedThrough ?? "no month yet"}
      </p>
      {data.kind === "all" ? (
        <div className="toolbar" role="group" aria-label="Lines">
          <span className="label">Show</span>
          {KINDS.map((k) => (
            <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {k === "expense" ? "Expenses" : "Income"}
            </button>
          ))}
        </div>
      ) : null}
      <p>
        Budget {m(budgeted)} · actual to date {m(actual)}
        {actual !== null && budgeted > 0 ? ` (${percent(actual / budgeted, locale)} of the year's budget)` : ""}
      </p>
      {lines.length === 0 ? (
        <p className="empty">No {kind} lines for this year.</p>
      ) : (
        <DataTable
          caption={`${kind} lines`}
          columns={[
            { key: "line", label: "Line", format: "text" },
            { key: "budgeted", label: "Budget", format: "text" },
            { key: "actual", label: "Actual to date", format: "text" },
            { key: "pace", label: "Pace", format: "text" },
          ]}
          rows={lines.map((l) => ({ line: l.program ? `${l.category} (${l.program})` : l.category, budgeted: m(l.budgeted), actual: m(l.actual), pace: l.paceLabel }))}
          locale={locale}
        />
      )}
      {lines.some((l) => l.pace === "over") ? (
        <p className={PACE_CLASS.over} role="status">
          Over budget: {lines.filter((l) => l.pace === "over").map((l) => l.category).join(", ")}.
        </p>
      ) : null}
      {data.mustSay
        .filter((n) => !n.startsWith("Can't tell yet"))
        .map((note) => (
          <p className="muted" key={note}>
            {note}
          </p>
        ))}
      <p className="muted">Source: {data.source}</p>
    </>
  );
}

function BudgetWidget() {
  const { connected, connectError, state, locale } = useToolResult("Mission Hours budget", budgetOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Budget check</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Reading the budget…">
        {(data) => <Budget data={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<BudgetWidget />);

import { useEffect, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { type DeadlinesOutput, deadlinesOutputSchema } from "../src/contracts/deadlines";
import { DataTable } from "./library/data-table";
import { count } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// Deadlines: the screen for grant_deadlines. A table of deadlines, overdue
// first, with buttons to widen the window (30, 90 or 180 days) or show the
// ones already submitted. Each button calls grant_deadlines again through the
// host, with the user's own token, so the server checks it like any call.

const STATE_LABEL = { overdue: "Overdue", due_soon: "Due soon", upcoming: "Upcoming", submitted: "Submitted" } as const;
const WINDOWS = [30, 90, 180] as const;

function Deadlines({ app, first, locale }: { app: App | null; first: DeadlinesOutput; locale: string }) {
  const [data, setData] = useState(first);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(first);
    setError(null);
  }, [first]);

  const windowDays = Math.round((Date.parse(data.to) - Date.parse(data.from)) / 86_400_000);

  async function reload(args: { days_ahead: number; include_submitted: boolean }) {
    if (!app) return;
    setLoading(true);
    setError(null);
    const next = await callTool(
      app,
      "grant_deadlines",
      { ...args, include_overdue: data.includeOverdue, ...(data.funder ? { funder: data.funder } : {}) },
      deadlinesOutputSchema,
    );
    setLoading(false);
    if (next.status === "ready") setData(next.data);
    else setError(next.status === "error" ? next.message : "The request was cancelled.");
  }

  return (
    <>
      <p className="sub">
        {data.from} to {data.to}
        {data.funder ? ` · ${data.funder}` : ""} · {count(data.counts.overdue, locale)} overdue · {count(data.counts.dueSoon, locale)} due soon ·{" "}
        {count(data.counts.upcoming, locale)} upcoming
      </p>
      <div className="toolbar" role="group" aria-label="Window">
        <span className="label">Next</span>
        {WINDOWS.map((days) => (
          <button type="button" key={days} aria-pressed={windowDays === days} disabled={loading || !app} onClick={() => void reload({ days_ahead: days, include_submitted: data.includeSubmitted })}>
            {days} days
          </button>
        ))}
        <button
          type="button"
          aria-pressed={data.includeSubmitted}
          disabled={loading || !app}
          onClick={() => void reload({ days_ahead: windowDays, include_submitted: !data.includeSubmitted })}
        >
          Show submitted
        </button>
      </div>
      {error ? (
        <p className="note error" role="alert">
          {error}
        </p>
      ) : null}
      {data.rows.length === 0 ? (
        <p className="empty">No deadlines in this window.</p>
      ) : (
        <DataTable
          caption="Grant deadlines"
          columns={[
            { key: "dueOn", label: "Due", format: "date" },
            { key: "state", label: "State", format: "text" },
            { key: "kindLabel", label: "What", format: "text" },
            { key: "grant", label: "Grant", format: "text" },
            { key: "funder", label: "Funder", format: "text" },
            { key: "note", label: "Note", format: "text" },
          ]}
          rows={data.rows.map((r) => ({ ...r, state: r.state === "submitted" ? `Submitted ${r.submittedOn ?? ""}` : `${STATE_LABEL[r.state]} (${r.daysAway} d)` }))}
          locale={locale}
        />
      )}
      {data.truncated ? <p className="muted">More deadlines than shown: ask for a shorter window in the chat.</p> : null}
      <p className="muted">Source: {data.source}</p>
    </>
  );
}

function DeadlinesWidget() {
  const { app, connected, connectError, state, locale } = useToolResult("Mission Hours deadlines", deadlinesOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Grant deadlines</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Reading the grants tracker…">
        {(data) => <Deadlines app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<DeadlinesWidget />);

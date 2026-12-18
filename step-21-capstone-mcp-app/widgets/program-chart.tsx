import { useEffect, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { PROGRAM_METRICS, type ProgramMetric, type ProgramNumbersOutput, programNumbersOutputSchema } from "../src/contracts/programs";
import { BarChart } from "./library/bar-chart";
import { DataTable } from "./library/data-table";
import { describeBars, scaleBars } from "./shared/chart";
import { count, shown } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// Program chart: the screen for program_numbers. Ranked bars per program for
// one measure (children served, participants, sessions held, classes), a
// table of every number, and buttons for the previous fiscal year.
//
// Student numbers may be "<5" or "hidden": those programs get no bar (a bar's
// length would reveal the number) and say so in the table.

const METRIC_LABEL: Record<ProgramMetric, string> = {
  childrenServed: "Children served",
  participants: "Participants",
  sessionsHeld: "Sessions held",
  classes: "Classes",
};

function Programs({ app, first, locale }: { app: App | null; first: ProgramNumbersOutput; locale: string }) {
  const [data, setData] = useState(first);
  const [metric, setMetric] = useState<ProgramMetric>("childrenServed");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(first);
    setError(null);
  }, [first]);

  async function year(fiscalYear: number) {
    if (!app) return;
    setLoading(true);
    setError(null);
    const next = await callTool(app, "program_numbers", { fiscal_year: fiscalYear, ...(data.program ? { program: data.program } : {}) }, programNumbersOutputSchema);
    setLoading(false);
    if (next.status === "ready") setData(next.data);
    else setError(next.status === "error" ? next.message : "The request was cancelled.");
  }

  const exact = data.rows.filter((r) => typeof r[metric] === "number");
  const bars = scaleBars(exact.map((r) => ({ key: r.slug, label: r.name, value: r[metric] as number })));
  const withheld = data.rows.length - exact.length;
  const format = (n: number) => count(n, locale);
  const fy = data.fiscalYear.year;

  return (
    <>
      <p className="sub">
        {data.fiscalYear.label}
        {data.fiscalYear.isCurrent ? " · year to date" : ""}
        {data.totals.childrenServedAllPrograms !== null ? ` · ${shown(data.totals.childrenServedAllPrograms, locale)} unique children across all programs` : ""}
      </p>
      <div className="toolbar" role="group" aria-label="Fiscal year">
        <span className="label">Year</span>
        <button type="button" disabled={loading || !app} onClick={() => void year(fy - 1)}>
          FY{fy - 1}
        </button>
        <button type="button" disabled={loading || !app || data.fiscalYear.isCurrent} onClick={() => void year(fy + 1)}>
          FY{fy + 1}
        </button>
      </div>
      <div className="toolbar" role="group" aria-label="Measure">
        <span className="label">Show</span>
        {PROGRAM_METRICS.map((m) => (
          <button type="button" key={m} aria-pressed={metric === m} onClick={() => setMetric(m)}>
            {METRIC_LABEL[m]}
          </button>
        ))}
      </div>
      {error ? (
        <p className="note error" role="alert">
          {error}
        </p>
      ) : null}
      {bars.length ? (
        <BarChart bars={bars} timeline={false} format={format} label={describeBars(bars, METRIC_LABEL[metric].toLowerCase(), format)} />
      ) : (
        <p className="empty">No {METRIC_LABEL[metric].toLowerCase()} to chart for this year.</p>
      )}
      {withheld ? <p className="muted">{withheld} program(s) not charted: their number is small, withheld or not reported yet.</p> : null}
      <details>
        <summary>Show every number as a table</summary>
        <DataTable
          caption="Program numbers"
          columns={[
            { key: "name", label: "Program", format: "text" },
            { key: "children", label: "Children served", format: "text" },
            { key: "participants", label: "Participants", format: "text" },
            { key: "classes", label: "Classes", format: "count" },
            { key: "sessions", label: "Sessions held", format: "text" },
          ]}
          rows={data.rows.map((r) => ({
            name: r.name,
            children: r.childrenServed === null ? "not reported" : shown(r.childrenServed, locale),
            participants: r.participants === null ? "not reported" : shown(r.participants, locale),
            classes: r.classes,
            sessions: `${count(r.sessionsHeld, locale)} of ${count(r.sessionsPlanned, locale)}`,
          }))}
          locale={locale}
        />
      </details>
      {data.mustSay.map((note) => (
        <p className="note warning" role="status" key={note}>
          {note}
        </p>
      ))}
      <p className="muted">Source: {data.source}</p>
    </>
  );
}

function ProgramChart() {
  const { app, connected, connectError, state, locale } = useToolResult("Mission Hours program chart", programNumbersOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Program numbers</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Counting the year…">
        {(data) => <Programs app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<ProgramChart />);

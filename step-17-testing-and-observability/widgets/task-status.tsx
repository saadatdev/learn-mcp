import { useCallback, useEffect, useRef, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { type GenerateOutput, type StatusOutput, generateOutput, statusOutput } from "../src/contracts/sales-report";
import { count, money } from "./shared/format";
import { Status, mount } from "./shared/status";
import { callTool, useToolResult } from "./shared/use-tool-result";

// TaskStatus: the screen for generate_sales_report (step 14). The report is
// built in the background by a Workflow, so the tool returns at once with a
// reportId; this screen then follows the run by calling get_report_status
// through the host every few seconds:
//
//   widget ──app.callServerTool("get_report_status", {reportId})──► host ──tools/call──► /mcp
//
// It is the same progress a Tasks client reads with tasks/get, for hosts that
// show widgets but don't support the Tasks extension. Every check is an
// ordinary tool call with the user's own token, so the server looks the report
// up only in the caller's company, for its starter or an admin. The widget
// sends the reportId and nothing else.

/** How often to check, matching the pollIntervalMs the server suggests to Tasks clients. */
const POLL_MS = 3_000;
/** Stop checking on our own after this long; the user can still press "Check now". */
const POLL_FOR_MS = 10 * 60_000;

/** The steps a report goes through, in order, as the screen shows them. */
const STEPS = [
  { key: "starting", label: "Started" },
  { key: "reading", label: "Reading orders" },
  { key: "awaiting_approval", label: "Ready for approval" },
  { key: "published", label: "Published" },
] as const;

/** Stages where nothing changes until a person acts, so polling would only spend calls. */
const WAITING_ON_A_PERSON: readonly StatusOutput["stage"][] = ["confirming", "awaiting_approval"];

function stepIndex(stage: StatusOutput["stage"]): number {
  if (stage === "confirming") return 0;
  return STEPS.findIndex((step) => step.key === stage); // -1 for a report that stopped: no step is lit
}

function Steps({ stage }: { stage: StatusOutput["stage"] }) {
  const current = stepIndex(stage);
  return (
    <ol className="chips" aria-label="Progress">
      {STEPS.map((step, i) => (
        <li className="chip" key={step.key} aria-current={i === current ? "step" : undefined} style={i <= current ? { fontWeight: 600 } : { opacity: 0.55 }}>
          {i < current ? "✓ " : ""}
          {step.label}
        </li>
      ))}
    </ol>
  );
}

function Report({ status, locale }: { status: StatusOutput; locale: string }) {
  const summary = status.summary;
  if (!summary) return null;
  return (
    <>
      <p>
        <strong>{money(summary.revenue, locale)}</strong> from {count(summary.orders, locale)} orders ({count(summary.units, locale)} units),{" "}
        {status.from} to {status.to}.
      </p>
      {summary.topProducts.length > 0 && (
        <ul className="lines" aria-label="Top products">
          {summary.topProducts.slice(0, 5).map((product) => (
            <li key={product.name}>
              <span>{product.name}</span>
              <span className="num">{money(product.revenue, locale)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function noteClass(status: StatusOutput): string {
  if (status.stage === "published" || status.stage === "awaiting_approval") return "note success";
  if (status.stage === "failed" || status.stage === "refused") return "note error";
  if (status.finished) return "note warning";
  return "note info";
}

function Progress({ app, first, locale }: { app: App | null; first: GenerateOutput; locale: string }) {
  const [status, setStatus] = useState<StatusOutput | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const startedAt = useRef(Date.now());

  const check = useCallback(async () => {
    if (!app) return;
    const result = await callTool(app, "get_report_status", { reportId: first.reportId }, statusOutput);
    if (result.status === "ready") {
      setStatus(result.data);
      setProblem(null);
    } else if (result.status === "error") {
      setProblem(result.message);
    }
  }, [app, first.reportId]);

  // Poll while the run is moving on its own; stop once it is finished, waiting
  // on a person, or after POLL_FOR_MS.
  const settled = status !== null && (status.finished || WAITING_ON_A_PERSON.includes(status.stage));
  useEffect(() => {
    if (settled || !app) return;
    const timer = setTimeout(() => {
      if (Date.now() - startedAt.current < POLL_FOR_MS) void check();
    }, status === null ? 0 : POLL_MS);
    return () => clearTimeout(timer);
  }, [app, check, settled, status]);

  const stage = status?.stage ?? first.stage;
  return (
    <>
      <p className="sub">
        {first.from} to {first.to} ({first.months} month{first.months === 1 ? "" : "s"})
      </p>
      <Steps stage={stage} />
      {status ? (
        <p className={noteClass(status)} role="status">
          {status.step.charAt(0).toUpperCase() + status.step.slice(1)}.
          {status.reason ? ` ${status.reason}` : ""}
          {!status.finished && status.stage === "reading" ? ` ${count(status.ordersRead, locale)} orders read.` : ""}
        </p>
      ) : (
        <p className="empty" role="status">
          Starting the report…
        </p>
      )}
      {problem && (
        <p className="note error" role="alert">
          {problem}
        </p>
      )}
      {status && <Report status={status} locale={locale} />}
      {status && !status.finished && (
        <div className="actions">
          <button type="button" onClick={() => void check()}>
            Check now
          </button>
        </div>
      )}
    </>
  );
}

function TaskStatus() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom report progress", generateOutput);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Sales report</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Starting the report…">
        {(data) => <Progress app={app} first={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<TaskStatus />);

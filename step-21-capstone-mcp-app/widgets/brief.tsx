import { type BriefOutput, briefOutputSchema } from "../src/contracts/brief";
import { KpiCards } from "./library/kpi-cards";
import { Panel } from "./library/panel";
import { DataTable } from "./library/data-table";
import { count, shown } from "./shared/format";
import { Status, mount } from "./shared/status";
import { useToolResult } from "./shared/use-tool-result";

// Brief: the screen for todays_brief. Headline counts, then the deadlines,
// the classes to look at, the clean-up list, and for directors the budget's
// state and staff's open questions. Every section is drawn from the result as
// it came; a director-only section that comes back null (for staff) is simply
// not drawn, so the widget never decides what a user may see.

const FLAG_LABEL = { waitlist: "Waitlist", full: "Full", under_enrolled: "Under half full", cancelled: "Cancelled" } as const;

function Notes({ data }: { data: BriefOutput }) {
  return (
    <>
      {data.mustSay.map((note) => (
        <p className="note warning" role="status" key={note}>
          {note}
        </p>
      ))}
      <p className="muted">Source: {data.source}</p>
    </>
  );
}

function Brief({ data, locale }: { data: BriefOutput; locale: string }) {
  const deadlines = [
    ...data.overdue.map((d) => ({ ...d, state: "Overdue" })),
    ...data.dueSoon.map((d) => ({ ...d, state: `In ${d.daysAway} day${d.daysAway === 1 ? "" : "s"}` })),
  ];
  return (
    <>
      <p className="sub">
        {data.today} · {data.fiscalYear.label}
        {data.currentTerm ? ` · ${data.currentTerm.name}` : ""} · {data.role}
      </p>
      <KpiCards
        metrics={data.kpis.map((k) => ({ metric: k.key, label: k.label, format: "count" as const, value: k.value, previous: null, change: null }))}
        comparisonLabel={null}
        locale={locale}
      />
      <div className="dashboard">
        <Panel id="deadlines" title="Grant deadlines" status={deadlines.length ? "ok" : "empty"} message="Nothing overdue or due soon." wide>
          <DataTable
            caption="Grant deadlines, overdue first"
            columns={[
              { key: "dueOn", label: "Due", format: "date" },
              { key: "state", label: "When", format: "text" },
              { key: "kind", label: "What", format: "text" },
              { key: "grant", label: "Grant", format: "text" },
              { key: "funder", label: "Funder", format: "text" },
            ]}
            rows={deadlines}
            locale={locale}
          />
        </Panel>
        <Panel id="classes" title="Classes to look at" status={data.classesToWatch.length ? "ok" : "empty"} message="No classes need a look this term." wide>
          <DataTable
            caption="Classes to look at"
            columns={[
              { key: "name", label: "Class", format: "text" },
              { key: "site", label: "Site", format: "text" },
              { key: "why", label: "Why", format: "text" },
              { key: "enrolled", label: "Enrolled", format: "text" },
              { key: "waitlisted", label: "Waitlist", format: "text" },
            ]}
            rows={data.classesToWatch.map((c) => ({
              name: c.name,
              site: c.site,
              why: FLAG_LABEL[c.flag],
              enrolled: `${shown(c.enrolled, locale)} of ${count(c.capacity, locale)}`,
              waitlisted: shown(c.waitlisted, locale),
            }))}
            locale={locale}
          />
        </Panel>
        <Panel id="cleanup" title="Clean-up" status={data.cleanup.length ? "ok" : "empty"} message="Nothing to clean up.">
          <ul className="lines">
            {data.cleanup.map((item) => (
              <li key={item.text}>{item.text}</li>
            ))}
          </ul>
        </Panel>
        {data.budget ? (
          <Panel id="budget" title="Budget (directors)" status="ok" message={null}>
            <ul className="lines">
              <li>
                Actuals entered through: <strong>{data.budget.booksClosedThrough ?? "no month yet"}</strong>
              </li>
              <li>Expense lines over budget: {count(data.budget.linesOver, locale)}</li>
              <li>Lines with no actuals (can't tell yet): {count(data.budget.linesWithoutActuals, locale)}</li>
            </ul>
          </Panel>
        ) : null}
        {data.openQuestions ? (
          <Panel id="questions" title="Questions staff logged" status={data.openQuestions.length ? "ok" : "empty"} message="No open questions.">
            <ul className="lines">
              {data.openQuestions.map((q) => (
                <li key={`${q.askedOn}-${q.question}`}>
                  <span className="muted">
                    {q.askedOn} · {q.topic}:{" "}
                  </span>
                  {q.question}
                </li>
              ))}
            </ul>
          </Panel>
        ) : null}
      </div>
      <Notes data={data} />
    </>
  );
}

function BriefWidget() {
  const { connected, connectError, state, locale } = useToolResult("Mission Hours brief", briefOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">Today's brief</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Gathering today's brief…">
        {(data) => <Brief data={data} locale={locale} />}
      </Status>
    </main>
  );
}

mount(<BriefWidget />);

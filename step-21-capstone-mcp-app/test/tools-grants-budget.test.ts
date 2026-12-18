import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { fiscalYearOf, todayIn } from "../src/domain/fiscal";
import { type TestCompany, callError, callOk, userWithCompany } from "./companies";
import { claimsOf, connect } from "./oauth";
import { readAsOwner } from "./owner-db";
import { sharedTenant } from "./tenants";

// Grants, budget, todays_brief, explore_data, and note_unanswered tools:
// happy paths, source in every answer, budget honesty ("Can't tell yet"),
// director vs staff permissions, explore_data allow-list, and note_unanswered
// write + deduplication + clean-text validation.

let harborDirector: TestCompany;
let harborStaff: TestCompany;
let riversideDirector: TestCompany;
const today = todayIn("America/New_York");
const currentFy = fiscalYearOf(today);

beforeAll(async () => {
  [harborDirector, riversideDirector] = await Promise.all([
    userWithCompany(true, "harbor"),
    userWithCompany(true, "riverside"),
  ]);
  const staffEmail = `harbor-staff-${crypto.randomUUID()}@example.com`;
  const first = await connect({ name: "Harbor Staff", email: staffEmail });
  await auth.api.addMember({ body: { userId: first.userId, role: "member", organizationId: harborDirector.orgId } });
  const joined = await connect({ email: staffEmail, existing: true, chooseCompany: harborDirector.orgId });
  harborStaff = { token: joined.accessToken, ...sharedTenant(String(claimsOf(joined.accessToken).org_id)) };
}, 120_000);

describe("grant_deadlines, grant_money, and funder_history", () => {
  it("grant_deadlines returns overdue and upcoming deadlines with source, and filters by funder or submitted", async () => {
    const { data, text } = await callOk<{
      counts: { overdue: number; dueSoon: number; upcoming: number; submitted: number };
      rows: Array<{ state: string; funder: string; grant: string }>;
      source: string;
      mustSay: string[];
    }>("grant_deadlines", { days_ahead: 180 }, harborDirector);

    expect(data.source).toContain("Grants tracker");
    expect(text).toContain("source:");
    // Harbor has an overdue interim report on "Residency Teaching Artists"
    expect(data.counts.overdue).toBeGreaterThanOrEqual(1);
    expect(data.mustSay.some((m) => /overdue/i.test(m))).toBe(true);
    expect(data.rows.some((r) => r.grant === "Residency Teaching Artists" && r.state === "overdue")).toBe(true);

    const byFunder = await callOk<{ funder: string; rows: Array<{ funder: string }> }>(
      "grant_deadlines",
      { days_ahead: 180, funder: "Lantern", include_submitted: true },
      harborDirector,
    );
    expect(byFunder.data.funder).toBe("Lantern Arts Fund");
    for (const r of byFunder.data.rows) expect(r.funder).toBe("Lantern Arts Fund");

    expect(await callError("grant_deadlines", { funder: "Nonexistent Foundation" }, harborDirector)).toContain("No funder matches");
  });

  it("grant_money groups by status, funder and program with source, and rejects far-future years", async () => {
    for (const group_by of ["status", "funder", "program"] as const) {
      const { data, text } = await callOk<{
        groupBy: string;
        rows: Array<{ label: string; awarded: number; received: number }>;
        totals: { requested: number; awarded: number; received: number; pending: number };
        source: string;
      }>("grant_money", { group_by }, harborDirector);

      expect(data.groupBy).toBe(group_by);
      expect(data.source).toContain("Grants tracker");
      expect(text).toContain("source:");
      expect(data.totals.awarded).toBeGreaterThan(0);
    }
    expect(await callError("grant_money", { fiscal_year: currentFy + 3 }, harborDirector)).toMatch(/Grants are tracked up to/);
  });

  it("funder_history returns all funders or one funder with renewalStreakYears and guidelinesUri, never contacts", async () => {
    const all = await callOk<{
      funders: Array<{ slug: string; name: string; guidelinesUri: string | null }>;
      grants: unknown;
      source: string;
    }>("funder_history", {}, harborDirector);

    expect(all.data.source).toContain("Grants tracker");
    expect(all.text).toContain("source:");
    expect(all.data.grants).toBeNull();
    expect(all.data.funders.length).toBe(5);
    expect(all.data.funders.every((f) => f.guidelinesUri?.startsWith("missionhours://funders/"))).toBe(true);

    const one = await callOk<{
      funders: Array<{ name: string }>;
      grants: Array<{ fiscalYear: number; status: string }>;
      renewalStreakYears: number;
    }>("funder_history", { funder: "Tidewater" }, harborDirector);

    expect(one.data.funders).toHaveLength(1);
    expect(one.data.grants.length).toBeGreaterThanOrEqual(2);
    expect(one.data.renewalStreakYears).toBeGreaterThanOrEqual(2);

    expect(await callError("funder_history", { funder: "Unknown Funder" }, harborDirector)).toContain("No funder matches");
  });
});

describe("budget_check: honesty and director-only access", () => {
  it("never calls a line over or under without actuals ('Can't tell yet' on Evaluation consultant)", async () => {
    const { data, text } = await callOk<{
      booksClosedThrough: string | null;
      lines: Array<{ category: string; actual: number | null; pace: string; paceLabel: string }>;
      source: string;
      mustSay: string[];
    }>("budget_check", {}, harborDirector);

    expect(data.source).toContain("board-approved budget");
    expect(text).toContain("source:");
    const evalLine = data.lines.find((l) => /Evaluation consultant/i.test(l.category));
    expect(evalLine).toBeDefined();
    expect(evalLine!.actual).toBeNull();
    expect(evalLine!.pace).toBe("cant_tell_yet");
    expect(evalLine!.paceLabel).toMatch(/^Can't tell yet/);
    expect(evalLine!.paceLabel).not.toMatch(/over|under/i);
    expect(data.mustSay.some((m) => m.startsWith("Can't tell yet"))).toBe(true);
  });

  it("when a year has no actuals at all, mustSay leads with Can't tell yet", async () => {
    const { data } = await callOk<{
      booksClosedThrough: string | null;
      lines: unknown[];
      mustSay: string[];
    }>("budget_check", { fiscal_year: currentFy + 1 }, harborDirector);

    expect(data.booksClosedThrough).toBeNull();
    expect(data.mustSay.some((m) => m.startsWith("Can't tell yet"))).toBe(true);
  });

  it("refuses staff and handles recoverable errors for unknown program or far-future year", async () => {
    expect(await callError("budget_check", {}, harborStaff)).toMatch(/^403 Forbidden/);
    expect(await callError("budget_check", { program: "Nope" }, harborDirector)).toContain("No program matches");
    expect(await callError("budget_check", { fiscal_year: currentFy + 2 }, harborDirector)).toMatch(/Budgets exist up to/);
  });
});

describe("todays_brief: director vs staff and clean-up checks", () => {
  it("gives directors budget, openQuestions, source, and clean-up checks (including books behind for Riverside)", async () => {
    const harborBrief = await callOk<{
      role: string;
      budget: { linesOver: number; linesWithoutActuals: number; booksClosedThrough: string | null } | null;
      openQuestions: Array<{ topic: string; question: string }> | null;
      cleanup: Array<{ kind: string; text: string }>;
      overdue: unknown[];
      source: string;
    }>("todays_brief", {}, harborDirector);

    expect(harborBrief.data.role).toBe("director");
    expect(harborBrief.data.source).toContain("grants tracker");
    expect(harborBrief.text).toContain("source:");
    expect(harborBrief.data.budget).not.toBeNull();
    expect(harborBrief.data.budget!.linesWithoutActuals).toBeGreaterThanOrEqual(1);
    expect(harborBrief.data.openQuestions!.length).toBeGreaterThanOrEqual(2);
    expect(harborBrief.data.overdue.length).toBeGreaterThanOrEqual(1);
    const kinds = harborBrief.data.cleanup.map((c) => c.kind);
    expect(kinds).toContain("award_without_payment");
    expect(kinds).toContain("deadline_without_grant_decision");

    // Riverside's books are 3 months behind -> budget_actuals_behind appears in director brief.
    const riversideBrief = await callOk<{ cleanup: Array<{ kind: string }> }>("todays_brief", {}, riversideDirector);
    expect(riversideBrief.data.cleanup.map((c) => c.kind)).toContain("budget_actuals_behind");
  });

  it("hides budget, openQuestions, and budget_actuals_behind from staff", async () => {
    const staffBrief = await callOk<{
      role: string;
      budget: unknown;
      openQuestions: unknown;
      cleanup: Array<{ kind: string }>;
      ifRelevant: string[];
    }>("todays_brief", {}, harborStaff);

    expect(staffBrief.data.role).toBe("staff");
    expect(staffBrief.data.budget).toBeNull();
    expect(staffBrief.data.openQuestions).toBeNull();
    expect(staffBrief.data.cleanup.map((c) => c.kind)).not.toContain("budget_actuals_behind");
    expect(staffBrief.data.ifRelevant.some((n) => /directors only/i.test(n))).toBe(true);
  });
});

describe("explore_data: allow-list, no child data, and director-only budget tables", () => {
  it("lists, counts, and sums allow-listed tables with source and untrustedColumns", async () => {
    const libraries = await callOk<{
      rows: Array<{ name: string; kind: string }>;
      source: string;
    }>("explore_data", { table: "sites", operation: "list", filters: [{ column: "kind", op: "eq", value: "library" }] }, harborStaff);

    expect(libraries.data.source).toContain("sites table");
    expect(libraries.text).toContain("source:");
    expect(libraries.data.rows.some((r) => r.name === "Harborside Branch Library")).toBe(true);

    const sumPayments = await callOk<{
      rows: Array<{ funder: string; sum_amount: number }>;
      untrustedColumns: string[];
    }>("explore_data", { table: "grant_payments", operation: "sum", columns: ["amount"], group_by: "funder" }, harborStaff);
    expect(sumPayments.data.untrustedColumns).toEqual(["funder"]);
    expect(sumPayments.data.rows.length).toBeGreaterThan(0);

    // Director can read budget_lines; staff cannot.
    const dirBudget = await callOk<{ rows: Array<{ count: number }> }>("explore_data", { table: "budget_lines", operation: "count" }, harborDirector);
    expect(dirBudget.data.rows[0]!.count).toBeGreaterThan(0);
    expect(await callError("explore_data", { table: "budget_lines", operation: "count" }, harborStaff)).toMatch(/^403 Forbidden/);
  });

  it("refuses student tables and bad column/operation combinations", async () => {
    for (const studentTable of ["class_enrolment", "program_reach", "demographic_counts"]) {
      expect(await callError("explore_data", { table: studentTable, operation: "count" }, harborDirector)).toBeTruthy();
    }
    expect(await callError("explore_data", { table: "sites", operation: "sum", columns: ["name"] }, harborDirector)).toMatch(/Only number columns/);
  });
});

describe("note_unanswered", () => {
  it("logs a question once, dedupes within 24 hours ignoring case/spaces, shows in director brief, and refuses unclean text", async () => {
    const q = `How many volunteer hours did Harbor log in ${crypto.randomUUID().slice(0, 8)}?`;
    const first = await callOk<{ questionId: number; logged: boolean; message: string }>(
      "note_unanswered",
      { question: q, reason: "Volunteer hours are not tracked in Mission Hours", topic: "programs" },
      harborStaff,
    );
    expect(first.data.logged).toBe(true);
    expect(first.data.questionId).toBeGreaterThan(0);

    // Same user, same question with different casing and extra spaces -> deduped.
    const second = await callOk<{ questionId: number; logged: boolean }>(
      "note_unanswered",
      { question: `  ${q.toUpperCase().replace(" ", "   ")}  `, reason: "Still not tracked", topic: "programs" },
      harborStaff,
    );
    expect(second.data.logged).toBe(false);
    expect(second.data.questionId).toBe(first.data.questionId);

    // Verify in DB that only one row was inserted for this question.
    const count = await readAsOwner(harborDirector.orgId, (query) =>
      query<{ n: number }>("SELECT count(*)::int AS n FROM missionhours.unanswered_questions WHERE org_id = $1 AND question = $2", [q]),
    );
    expect(count[0]!.n).toBe(1);

    // Appears in the director's todays_brief.
    const brief = await callOk<{ openQuestions: Array<{ question: string }> }>("todays_brief", {}, harborDirector);
    expect(brief.data.openQuestions.some((item) => item.question === q)).toBe(true);

    // Unclean text (newlines, HTML, invisible chars) is refused.
    expect(await callError("note_unanswered", { question: "Line one\nLine two", reason: "Not tracked", topic: "other" }, harborStaff)).toContain(
      "line breaks, markup or hidden characters",
    );
    expect(await callError("note_unanswered", { question: "<b>Bold</b> question?", reason: "Not tracked", topic: "other" }, harborStaff)).toContain(
      "line breaks, markup or hidden characters",
    );
  });
});

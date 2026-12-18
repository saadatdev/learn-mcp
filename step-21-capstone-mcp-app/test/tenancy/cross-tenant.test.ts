import { beforeAll, describe, expect, it } from "vitest";
import { EXPLORE_TABLES } from "../../src/domain/explore";
import { readSettings } from "../../src/domain/settings";
import { SKILL_NAMES } from "../../src/skills/catalog";
import { type TestCompany, callError, callOk, inOwnerTransaction, userWithCompany } from "../companies";
import { rpc } from "../mcp";

// Cross-tenant isolation suite: Harbor Writers vs Riverside Readers.
// Proves neither nonprofit can ever see the other's data through any tool,
// resource, prompt completion, skill, or KV settings cache entry.

let harbor: TestCompany;
let riverside: TestCompany;

// Distinctive names unique to each nonprofit's sample data.
const HARBOR_MARKERS = [
  "In-School Writing Residencies",
  "Teen Publishing Lab",
  "Pier Street Elementary",
  "Tidewater Family Foundation",
  "Lantern Arts Fund",
  "Printing and publishing",
  "Studio rent",
];

const RIVERSIDE_MARKERS = [
  "Reading Buddies",
  "Family Literacy Nights",
  "Willow Avenue Elementary",
  "Concourse Community Trust",
  "Bookmark Bank Foundation",
  "Volunteer coordination",
  "Family night meals",
];

const HARBOR_ONLY_TERM = "Winter Harbor Canary 2027";
const HARBOR_CANARY_QUESTION = "Canary question only Harbor Writers should ever see?";

function expectNoneOf(haystack: string, needles: readonly string[], label: string): void {
  for (const needle of needles) {
    expect(haystack, `${label} must not contain "${needle}"`).not.toContain(needle);
  }
}

beforeAll(async () => {
  [harbor, riverside] = await Promise.all([
    userWithCompany(true, "harbor"),
    userWithCompany(true, "riverside"),
  ]);
  // Add a Harbor-only term so term_review prompt completion can be proved tenant-scoped.
  await inOwnerTransaction(async (client) => {
    await client.query(
      `INSERT INTO missionhours.terms (org_id, name, season, starts_on, ends_on)
       VALUES ($1, $2, 'spring', '2027-01-05', '2027-01-25')`,
      [harbor.orgId, HARBOR_ONLY_TERM],
    );
  });
  // Log a Harbor-only unanswered question so todays_brief isolation is proved on live writes too.
  await callOk(
    "note_unanswered",
    { question: HARBOR_CANARY_QUESTION, reason: "Canary isolation check", topic: "other" },
    harbor,
  );
}, 120_000);

describe("cross-tenant isolation: Harbor Writers vs Riverside Readers", () => {
  describe("every tool returns only the caller's nonprofit data", () => {
    it("todays_brief isolates deadlines, classes, cleanup, budget, and open questions", async () => {
      const [h, r] = await Promise.all([callOk("todays_brief", { days: 60 }, harbor), callOk("todays_brief", { days: 60 }, riverside)]);
      const hJson = JSON.stringify(h);
      const rJson = JSON.stringify(r);
      expect(hJson).toContain(HARBOR_CANARY_QUESTION);
      expect(rJson).not.toContain(HARBOR_CANARY_QUESTION);
      expectNoneOf(hJson, RIVERSIDE_MARKERS, "Harbor todays_brief");
      expectNoneOf(rJson, HARBOR_MARKERS, "Riverside todays_brief");
    });

    it("program_numbers isolates programs and refuses another nonprofit's program name", async () => {
      const [h, r] = await Promise.all([callOk("program_numbers", {}, harbor), callOk("program_numbers", {}, riverside)]);
      expectNoneOf(JSON.stringify(h), RIVERSIDE_MARKERS, "Harbor program_numbers");
      expectNoneOf(JSON.stringify(r), HARBOR_MARKERS, "Riverside program_numbers");

      const hAskR = await callError("program_numbers", { program: "Reading Buddies" }, harbor);
      expect(hAskR).toContain("No program matches");
      expectNoneOf(hAskR, RIVERSIDE_MARKERS.filter((m) => m !== "Reading Buddies"), "Harbor refusal");

      const rAskH = await callError("program_numbers", { program: "Teen Publishing Lab" }, riverside);
      expect(rAskH).toContain("No program matches");
      expectNoneOf(rAskH, HARBOR_MARKERS.filter((m) => m !== "Teen Publishing Lab"), "Riverside refusal");
    });

    it("class_status and term_numbers isolate classes, sites, and programs", async () => {
      const [hClass, rClass, hTerm, rTerm] = await Promise.all([
        callOk("class_status", {}, harbor),
        callOk("class_status", {}, riverside),
        callOk("term_numbers", {}, harbor),
        callOk("term_numbers", {}, riverside),
      ]);
      expectNoneOf(JSON.stringify(hClass), RIVERSIDE_MARKERS, "Harbor class_status");
      expectNoneOf(JSON.stringify(rClass), HARBOR_MARKERS, "Riverside class_status");
      expectNoneOf(JSON.stringify(hTerm), RIVERSIDE_MARKERS, "Harbor term_numbers");
      expectNoneOf(JSON.stringify(rTerm), HARBOR_MARKERS, "Riverside term_numbers");
    });

    it("demographics isolates counts and refuses another nonprofit's program filter", async () => {
      const [h, r] = await Promise.all([
        callOk<{ total: number | string }>("demographics", { dimension: "grade_band" }, harbor),
        callOk<{ total: number | string }>("demographics", { dimension: "grade_band" }, riverside),
      ]);
      expect(h.data.total).not.toEqual(r.data.total);
      expect(await callError("demographics", { dimension: "grade_band", program: "Reading Buddies" }, harbor)).toContain("No program matches");
      expect(await callError("demographics", { dimension: "grade_band", program: "Teen Publishing Lab" }, riverside)).toContain("No program matches");
    });

    it("grant_deadlines, grant_money, and funder_history isolate funders, grants, and deadlines", async () => {
      const [hDead, rDead, hMoney, rMoney, hFund, rFund] = await Promise.all([
        callOk("grant_deadlines", { days_ahead: 365, include_submitted: true }, harbor),
        callOk("grant_deadlines", { days_ahead: 365, include_submitted: true }, riverside),
        callOk("grant_money", { group_by: "funder" }, harbor),
        callOk("grant_money", { group_by: "funder" }, riverside),
        callOk("funder_history", {}, harbor),
        callOk("funder_history", {}, riverside),
      ]);
      expectNoneOf(JSON.stringify(hDead), RIVERSIDE_MARKERS, "Harbor grant_deadlines");
      expectNoneOf(JSON.stringify(rDead), HARBOR_MARKERS, "Riverside grant_deadlines");
      expectNoneOf(JSON.stringify(hMoney), RIVERSIDE_MARKERS, "Harbor grant_money");
      expectNoneOf(JSON.stringify(rMoney), HARBOR_MARKERS, "Riverside grant_money");
      expectNoneOf(JSON.stringify(hFund), RIVERSIDE_MARKERS, "Harbor funder_history");
      expectNoneOf(JSON.stringify(rFund), HARBOR_MARKERS, "Riverside funder_history");

      expect(await callError("funder_history", { funder: "Concourse Community Trust" }, harbor)).toContain("No funder matches");
      expect(await callError("funder_history", { funder: "Tidewater Family Foundation" }, riverside)).toContain("No funder matches");
    });

    it("budget_check isolates budget lines and actuals", async () => {
      const [h, r] = await Promise.all([callOk("budget_check", {}, harbor), callOk("budget_check", {}, riverside)]);
      expectNoneOf(JSON.stringify(h), RIVERSIDE_MARKERS, "Harbor budget_check");
      expectNoneOf(JSON.stringify(r), HARBOR_MARKERS, "Riverside budget_check");
    });

    it("explore_data isolates every allow-listed table, even with smuggled orgId arguments", async () => {
      for (const table of EXPLORE_TABLES) {
        const [h, r] = await Promise.all([
          callOk("explore_data", { table, operation: "list", limit: 50, orgId: riverside.orgId, org_id: riverside.orgId }, harbor),
          callOk("explore_data", { table, operation: "list", limit: 50, orgId: harbor.orgId, org_id: harbor.orgId }, riverside),
        ]);
        expectNoneOf(JSON.stringify(h), RIVERSIDE_MARKERS, `Harbor explore_data(${table})`);
        expectNoneOf(JSON.stringify(r), HARBOR_MARKERS, `Riverside explore_data(${table})`);
      }
    });
  });

  describe("resources, prompts, skills, and KV settings cache are tenant-isolated", () => {
    it("funder guidelines resources: list, read, and completion never cross nonprofits", async () => {
      const [hList, rList] = await Promise.all([
        rpc<{ resources: Array<{ uri: string }> }>("resources/list", {}, { token: harbor.token }),
        rpc<{ resources: Array<{ uri: string }> }>("resources/list", {}, { token: riverside.token }),
      ]);
      const hUris = hList.result!.resources.map((r) => r.uri);
      const rUris = rList.result!.resources.map((r) => r.uri);
      expect(hUris).toContain("missionhours://funders/tidewater-family-foundation/guidelines");
      expect(hUris).not.toContain("missionhours://funders/concourse-community-trust/guidelines");
      expect(rUris).toContain("missionhours://funders/concourse-community-trust/guidelines");
      expect(rUris).not.toContain("missionhours://funders/tidewater-family-foundation/guidelines");

      // Direct read of the other nonprofit's guidelines URI is refused (not found).
      const hReadR = await rpc(
        "resources/read",
        { uri: "missionhours://funders/concourse-community-trust/guidelines" },
        { name: "missionhours://funders/concourse-community-trust/guidelines", token: harbor.token },
      );
      expect(hReadR.error).toBeDefined();
      expect(hReadR.result).toBeUndefined();

      const rReadH = await rpc(
        "resources/read",
        { uri: "missionhours://funders/tidewater-family-foundation/guidelines" },
        { name: "missionhours://funders/tidewater-family-foundation/guidelines", token: riverside.token },
      );
      expect(rReadH.error).toBeDefined();
      expect(rReadH.result).toBeUndefined();

      // Slug completion never leaks the other nonprofit's slugs.
      const [hComp, rComp] = await Promise.all([
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/resource", uri: "missionhours://funders/{slug}/guidelines" }, argument: { name: "slug", value: "" } },
          { token: harbor.token },
        ),
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/resource", uri: "missionhours://funders/{slug}/guidelines" }, argument: { name: "slug", value: "" } },
          { token: riverside.token },
        ),
      ]);
      expect(hComp.result!.completion.values).not.toContain("concourse-community-trust");
      expect(rComp.result!.completion.values).not.toContain("tidewater-family-foundation");
    });

    it("prompt completions for grant_report_numbers and term_review return only the caller's data", async () => {
      const [hFunders, rFunders, hTerms, rTerms] = await Promise.all([
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/prompt", name: "grant_report_numbers" }, argument: { name: "funder", value: "" } },
          { token: harbor.token },
        ),
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/prompt", name: "grant_report_numbers" }, argument: { name: "funder", value: "" } },
          { token: riverside.token },
        ),
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/prompt", name: "term_review" }, argument: { name: "term", value: "Canary" } },
          { token: harbor.token },
        ),
        rpc<{ completion: { values: string[] } }>(
          "completion/complete",
          { ref: { type: "ref/prompt", name: "term_review" }, argument: { name: "term", value: "Canary" } },
          { token: riverside.token },
        ),
      ]);
      expect(hFunders.result!.completion.values).toContain("Tidewater Family Foundation");
      expect(hFunders.result!.completion.values).not.toContain("Concourse Community Trust");
      expect(rFunders.result!.completion.values).toContain("Concourse Community Trust");
      expect(rFunders.result!.completion.values).not.toContain("Tidewater Family Foundation");

      expect(hTerms.result!.completion.values).toEqual([HARBOR_ONLY_TERM]);
      expect(rTerms.result!.completion.values).toEqual([]);
    });

    it("skills are identical shared know-how and contain zero tenant data", async () => {
      const [hSkills, rSkills] = await Promise.all([
        rpc<{ skills: Array<{ name: string; uri: string }> }>("skills/list", {}, { token: harbor.token }),
        rpc<{ skills: Array<{ name: string; uri: string }> }>("skills/list", {}, { token: riverside.token }),
      ]);
      expect(hSkills.result!.skills).toEqual(rSkills.result!.skills);
      for (const name of SKILL_NAMES) {
        const [hRead, rRead] = await Promise.all([
          callOk<{ text: string }>("read_skill", { skill: name }, harbor),
          callOk<{ text: string }>("read_skill", { skill: name }, riverside),
        ]);
        expect(hRead.data.text).toBe(rRead.data.text);
        expectNoneOf(hRead.data.text, [...HARBOR_MARKERS, ...RIVERSIDE_MARKERS], `skill ${name}`);
      }
    });

    it("KV settings cache (org:<orgId>:settings) keeps each nonprofit's settings separate", async () => {
      // Give Harbor a distinct min_group_size (10) in Neon, leaving Riverside at 5.
      await inOwnerTransaction(async (client) => {
        await client.query(`UPDATE missionhours.org_settings SET min_group_size = 10 WHERE org_id = $1`, [harbor.orgId]);
      });
      // Use fresh tenants or readSettings directly; harbor's cache may already have 5 from earlier tests,
      // so verify with two fresh companies seeded with distinct min_group_size values.
      const [freshA, freshB] = await Promise.all([userWithCompany(true, "harbor"), userWithCompany(true, "riverside")]);
      await inOwnerTransaction(async (client) => {
        await client.query(`UPDATE missionhours.org_settings SET min_group_size = 12 WHERE org_id = $1`, [freshA.orgId]);
        await client.query(`UPDATE missionhours.org_settings SET min_group_size = 5 WHERE org_id = $1`, [freshB.orgId]);
      });
      // Prime both KV caches, then read again (cache hit).
      expect((await readSettings(freshA)).minGroupSize).toBe(12);
      expect((await readSettings(freshB)).minGroupSize).toBe(5);
      expect((await readSettings(freshA)).minGroupSize).toBe(12);
      expect((await readSettings(freshB)).minGroupSize).toBe(5);
    });
  });
});

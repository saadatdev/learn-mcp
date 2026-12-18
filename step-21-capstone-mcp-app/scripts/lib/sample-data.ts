// SAMPLE DATA ONLY. This fork is public, so every row here is invented:
// two fictional youth nonprofits, "Harbor Writers" and "Riverside Readers",
// their programs, sites, terms, classes, funders, grants and budget.
//
// What is never here, by design (CLIENT.md, SECURITY.md):
//   * no child: no names, contacts, addresses or birth dates, no per-child
//     rows at all; student numbers are AGGREGATES only (enrolment per class,
//     children per program and year, children per demographic category);
//   * no person at a funder: funders are organisations, with public-style
//     guidelines and no contact names, emails, phones or addresses;
//   * no real organisation: every nonprofit, funder, site and program name is
//     made up. Neighbourhood and borough names are real places, never addresses.
//
// The data is generated relative to "today", so the demo always has a last
// fiscal year that is complete and a current one that is part-way through,
// with upcoming and overdue deadlines, a running term and books closed to a
// recent month. It is deterministic: the same company and date always give the
// same rows (a small seeded random generator, not Math.random).
//
// Some values are small on purpose, so the privacy rules show up in the demo:
// a class with 3 children enrolled shows "<5", and the categories of 1 to 4
// children in demographics are suppressed.

import { addDays, fiscalYearOf, fiscalYearRange } from "../../src/domain/fiscal.ts";

export type SampleOrg = "harbor" | "riverside";
export const SAMPLE_ORGS: readonly SampleOrg[] = ["harbor", "riverside"];

/** How each sample nonprofit appears in the sign-in database. */
export const ORG_PROFILE: Record<SampleOrg, { name: string; slug: string }> = {
  harbor: { name: "Harbor Writers", slug: "harbor-writers" },
  riverside: { name: "Riverside Readers", slug: "riverside-readers" },
};

/** The marker on sample unanswered questions, so a re-seed replaces only these. */
export const SAMPLE_ASKER = "sample-seed";

type Row = Record<string, string | number | boolean | null>;

/** Every table's rows for one company, in insert order (parents first). */
export type SampleData = {
  org_settings: Row[];
  sites: Row[];
  programs: Row[];
  terms: Row[];
  classes: Row[];
  class_enrolment: Row[];
  program_reach: Row[];
  demographic_counts: Row[];
  funders: Row[];
  grants: Row[];
  grant_deadlines: Row[];
  grant_payments: Row[];
  budget_lines: Row[];
  budget_actuals: Row[];
  unanswered_questions: Row[];
};

/** The tables in the order they are filled (and emptied in reverse). */
export const TABLE_ORDER: readonly (keyof SampleData)[] = [
  "org_settings",
  "sites",
  "programs",
  "terms",
  "classes",
  "class_enrolment",
  "program_reach",
  "demographic_counts",
  "funders",
  "grants",
  "grant_deadlines",
  "grant_payments",
  "budget_lines",
  "budget_actuals",
  "unanswered_questions",
];

/** A tiny seeded generator (mulberry32), so the sample is the same every time. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const money = (n: number) => Math.round(n / 50) * 50;

// ---------------------------------------------------------------------------
// The two companies. Everything below is fiction.

type SiteSpec = { name: string; area: string; kind: string };
type ProgramSpec = {
  slug: string;
  name: string;
  kind: string;
  description: string;
  seasons: Array<"fall" | "spring" | "summer">;
  classesPerTerm: number;
  capacity: [number, number];
  grades: string[];
  /** Fraction of registrations that are unique children (a child takes more than one class). */
  uniqueShare: number;
};
type FunderSpec = { slug: string; name: string; kind: string; focus: string; guidelines: string };
type GrantSpec = {
  funder: string;
  program: string | null;
  name: string;
  /** Requested amount for the current fiscal year. */
  amount: number;
  /** What happens to this year's request. */
  current: "awarded_paid" | "awarded_unpaid" | "submitted" | "submitted_long" | "drafting" | "prospect" | "declined";
  /** Did the previous year's request succeed? */
  previous: "closed" | "declined" | "none";
  restricted: boolean;
};

const HARBOR = {
  sites: [
    { name: "Pier Street Elementary", area: "Brooklyn: Red Hook", kind: "school" },
    { name: "Bayview Middle School", area: "Brooklyn: Sunset Park", kind: "school" },
    { name: "Harborside Branch Library", area: "Brooklyn: Gowanus", kind: "library" },
    { name: "Lighthouse Community Center", area: "Brooklyn: Red Hook", kind: "community_center" },
    { name: "The Harbor Writers Studio", area: "Brooklyn: Red Hook", kind: "own_space" },
  ],
  programs: [
    {
      slug: "school-residencies",
      name: "In-School Writing Residencies",
      kind: "in_school",
      description: "Teaching artists co-teach 12-week writing units in partner schools.",
      seasons: ["fall", "spring"],
      classesPerTerm: 4,
      capacity: [22, 28],
      grades: ["3-5", "6-8"],
      uniqueShare: 0.95,
    },
    {
      slug: "after-school-workshops",
      name: "After-School Story Workshops",
      kind: "after_school",
      description: "Weekly small-group fiction and poetry workshops after school.",
      seasons: ["fall", "spring"],
      classesPerTerm: 3,
      capacity: [12, 16],
      grades: ["3-5", "6-8"],
      uniqueShare: 0.8,
    },
    {
      slug: "summer-camp",
      name: "Summer Writing Camp",
      kind: "summer",
      description: "Two-week day camps ending in a public reading.",
      seasons: ["summer"],
      classesPerTerm: 3,
      capacity: [18, 24],
      grades: ["K-2", "3-5", "6-8"],
      uniqueShare: 0.9,
    },
    {
      slug: "teen-publishing-lab",
      name: "Teen Publishing Lab",
      kind: "publishing",
      description: "Teens edit, design and print an annual anthology.",
      seasons: ["fall", "spring"],
      classesPerTerm: 1,
      capacity: [8, 10],
      grades: ["9-12"],
      uniqueShare: 0.7,
    },
  ] as ProgramSpec[],
  funders: [
    {
      slug: "tidewater-family-foundation",
      name: "Tidewater Family Foundation",
      kind: "family_foundation",
      focus: "Literacy and the arts for children in coastal Brooklyn neighbourhoods.",
      guidelines: GUIDELINES("Tidewater Family Foundation", "two-year general operating and program grants", "1 March", "number of unique children served and sessions held per program"),
    },
    {
      slug: "lantern-arts-fund",
      name: "Lantern Arts Fund",
      kind: "foundation",
      focus: "Arts education led by working artists.",
      guidelines: GUIDELINES("Lantern Arts Fund", "one-year project grants for arts education", "15 October", "participants (registrations), unique children, and teaching-artist hours"),
    },
    {
      slug: "city-youth-arts-initiative",
      name: "City Youth Arts Initiative (sample)",
      kind: "government",
      focus: "Public funding for after-school arts in under-served neighbourhoods.",
      guidelines: GUIDELINES("City Youth Arts Initiative", "reimbursement contracts for after-school programs", "30 April", "enrolment by site and term, and demographics by grade band and borough"),
    },
    {
      slug: "greenlight-corporate-giving",
      name: "Greenlight Corporate Giving",
      kind: "corporate",
      focus: "Employee-nominated community programs.",
      guidelines: GUIDELINES("Greenlight Corporate Giving", "one-year sponsorships", "1 December", "children served and one story of impact (no child's name)"),
    },
    {
      slug: "maple-finch-daf",
      name: "Maple & Finch Giving Account",
      kind: "donor_advised_fund",
      focus: "Unrestricted support recommended by individual donors.",
      guidelines: GUIDELINES("Maple & Finch Giving Account", "unrestricted gifts", "rolling", "a short annual letter with total children served"),
    },
  ] as FunderSpec[],
  grants: [
    { funder: "tidewater-family-foundation", program: null, name: "General Operating Support", amount: 60000, current: "awarded_paid", previous: "closed", restricted: false },
    { funder: "lantern-arts-fund", program: "school-residencies", name: "Residency Teaching Artists", amount: 35000, current: "awarded_unpaid", previous: "closed", restricted: true },
    { funder: "city-youth-arts-initiative", program: "after-school-workshops", name: "After-School Arts Contract", amount: 48000, current: "submitted_long", previous: "closed", restricted: true },
    { funder: "greenlight-corporate-giving", program: "teen-publishing-lab", name: "Anthology Printing Sponsorship", amount: 8000, current: "drafting", previous: "declined", restricted: true },
    { funder: "maple-finch-daf", program: null, name: "Unrestricted Gift", amount: 10000, current: "awarded_paid", previous: "closed", restricted: false },
    { funder: "lantern-arts-fund", program: "summer-camp", name: "Summer Camp Expansion", amount: 20000, current: "submitted", previous: "none", restricted: true },
    { funder: "tidewater-family-foundation", program: "teen-publishing-lab", name: "Teen Editors Stipends", amount: 12000, current: "prospect", previous: "none", restricted: true },
  ] as GrantSpec[],
  expenses: [
    ["Teaching artist pay", "school-residencies", 98000],
    ["Teaching artist pay", "after-school-workshops", 52000],
    ["Teaching artist pay", "summer-camp", 30000],
    ["Program supplies", "after-school-workshops", 6000],
    ["Printing and publishing", "teen-publishing-lab", 9500],
    ["Staff salaries", null, 165000],
    ["Studio rent", null, 42000],
    ["Insurance and audit", null, 14000],
  ] as Array<[string, string | null, number]>,
  income: [
    ["Foundation grants", null, 140000],
    ["Government contracts", null, 48000],
    ["Individual donations", null, 95000],
    ["Spring benefit", null, 70000],
    ["School partnership fees", "school-residencies", 64000],
  ] as Array<[string, string | null, number]>,
  /** Books closed through the month before last: not behind. */
  booksLag: 2,
};

const RIVERSIDE = {
  sites: [
    { name: "Riverside Branch Library", area: "Bronx: Mott Haven", kind: "library" },
    { name: "Willow Avenue Elementary", area: "Bronx: Port Morris", kind: "school" },
    { name: "Concourse Family Center", area: "Bronx: Concourse", kind: "community_center" },
    { name: "Riverside Readers Online", area: "Online", kind: "online" },
  ],
  programs: [
    {
      slug: "reading-buddies",
      name: "Reading Buddies",
      kind: "after_school",
      description: "Volunteer reading partners for early readers, twice a week.",
      seasons: ["fall", "spring"],
      classesPerTerm: 3,
      capacity: [14, 18],
      grades: ["K-2", "3-5"],
      uniqueShare: 0.85,
    },
    {
      slug: "summer-reading-club",
      name: "Summer Reading Club",
      kind: "summer",
      description: "A six-week library reading club with weekly author visits.",
      seasons: ["summer"],
      classesPerTerm: 2,
      capacity: [20, 25],
      grades: ["K-2", "3-5"],
      uniqueShare: 0.95,
    },
    {
      slug: "family-literacy-nights",
      name: "Family Literacy Nights",
      kind: "workshop",
      description: "Monthly evening workshops for children and their caregivers.",
      seasons: ["fall", "spring"],
      classesPerTerm: 1,
      capacity: [10, 12],
      grades: ["K-2"],
      uniqueShare: 0.6,
    },
  ] as ProgramSpec[],
  funders: [
    {
      slug: "concourse-community-trust",
      name: "Concourse Community Trust",
      kind: "foundation",
      focus: "Early literacy in the South Bronx.",
      guidelines: GUIDELINES("Concourse Community Trust", "one-year program grants", "1 February", "unique children served by grade band, and reading sessions held"),
    },
    {
      slug: "city-youth-arts-initiative",
      name: "City Youth Arts Initiative (sample)",
      kind: "government",
      focus: "Public funding for after-school programs in under-served neighbourhoods.",
      guidelines: GUIDELINES("City Youth Arts Initiative", "reimbursement contracts for after-school programs", "30 April", "enrolment by site and term, and demographics by grade band and borough"),
    },
    {
      slug: "bookmark-bank-foundation",
      name: "Bookmark Bank Foundation",
      kind: "corporate",
      focus: "Books in the hands of children who own few.",
      guidelines: GUIDELINES("Bookmark Bank Foundation", "book-purchase grants", "15 September", "books given out and children served"),
    },
  ] as FunderSpec[],
  grants: [
    { funder: "concourse-community-trust", program: "reading-buddies", name: "Reading Buddies Program Grant", amount: 40000, current: "awarded_paid", previous: "closed", restricted: true },
    { funder: "city-youth-arts-initiative", program: null, name: "After-School Literacy Contract", amount: 30000, current: "submitted", previous: "closed", restricted: false },
    { funder: "bookmark-bank-foundation", program: "summer-reading-club", name: "Summer Books Grant", amount: 6000, current: "declined", previous: "closed", restricted: true },
    { funder: "concourse-community-trust", program: "family-literacy-nights", name: "Family Nights Pilot", amount: 9000, current: "drafting", previous: "none", restricted: true },
  ] as GrantSpec[],
  expenses: [
    ["Volunteer coordination", "reading-buddies", 38000],
    ["Books and materials", "summer-reading-club", 9000],
    ["Books and materials", "reading-buddies", 7000],
    ["Family night meals", "family-literacy-nights", 4500],
    ["Staff salaries", null, 88000],
    ["Insurance and audit", null, 8000],
  ] as Array<[string, string | null, number]>,
  income: [
    ["Foundation grants", null, 55000],
    ["Government contracts", null, 30000],
    ["Individual donations", null, 52000],
    ["Book drive", null, 9000],
  ] as Array<[string, string | null, number]>,
  /** One month further behind, so the brief shows the "books behind" clean-up item to the director. */
  booksLag: 3,
};

/** A funder's public guidelines, as a short Markdown page (no contacts). */
function GUIDELINES(name: string, what: string, due: string, report: string): string {
  return [
    `# ${name}: guidelines (sample)`,
    "",
    `**What they fund:** ${what}.`,
    "",
    `**Application window:** full proposals are due by ${due} each year, after an invitation or a letter of inquiry.`,
    "",
    "**What a report must include:**",
    "",
    `- ${report[0]!.toUpperCase()}${report.slice(1)}.`,
    "- Spending against the approved budget for the grant period, with actuals.",
    "- Any change to the program that the funder should know about.",
    "",
    "**Privacy:** never send a child's name, photo or contact details. Totals only.",
    "",
    "_This is sample text written for a demo. It is not the guidance of any real funder._",
  ].join("\n");
}

// ---------------------------------------------------------------------------

type Term = { id: number; name: string; season: "fall" | "spring" | "summer"; startsOn: string; endsOn: string; fy: number };

/** The terms of a fiscal year (July to June): summer, fall, then spring. */
function termsOf(fy: number): Omit<Term, "id">[] {
  const start = fy - 1;
  return [
    { name: `Summer ${start}`, season: "summer", startsOn: `${start}-07-07`, endsOn: `${start}-08-15`, fy },
    { name: `Fall ${start}`, season: "fall", startsOn: `${start}-09-15`, endsOn: `${start}-12-19`, fy },
    { name: `Spring ${fy}`, season: "spring", startsOn: `${fy}-02-02`, endsOn: `${fy}-05-29`, fy },
  ];
}

/** Split a total over weights, as whole numbers that add up exactly. */
function split(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (total * w) / sum);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i]! += 1;
    left -= 1;
  }
  return out;
}

/** The demographic categories, with weights. A few are small on purpose (suppression). */
const DEMOGRAPHICS: Record<string, Array<[string, number]>> = {
  borough: [["Brooklyn", 70], ["Bronx", 22], ["Manhattan", 6], ["Queens", 1.2], ["Staten Island", 0.4]],
  gender: [["Girl", 52], ["Boy", 45], ["Another gender", 1.2], ["Not reported", 1.8]],
  race_ethnicity: [["Latino or Hispanic", 46], ["Black", 30], ["Asian", 9], ["White", 8], ["Two or more", 5], ["Not reported", 2]],
  lunch_eligibility: [["Eligible", 78], ["Not eligible", 14], ["Not reported", 8]],
  home_language: [["English", 48], ["Spanish", 38], ["Chinese", 6], ["Arabic", 3], ["Bengali", 1.1], ["Other", 3.9]],
};

/**
 * One company's sample data, relative to `today` (YYYY-MM-DD). The previous
 * fiscal year is complete; the current one runs up to today.
 */
export function sampleData(org: SampleOrg, orgId: string, today: string): SampleData {
  const spec = org === "harbor" ? HARBOR : RIVERSIDE;
  const random = generator(org === "harbor" ? 20_21 : 70_21);
  const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const currentFy = fiscalYearOf(today);
  const years = [currentFy - 1, currentFy];

  const data: SampleData = {
    org_settings: [{ org_id: orgId, timezone: "America/New_York", fiscal_year_start_month: 7, currency: "USD", min_group_size: 5 }],
    sites: spec.sites.map((s: SiteSpec, i) => ({ org_id: orgId, site_id: i + 1, name: s.name, area: s.area, kind: s.kind })),
    programs: spec.programs.map((p, i) => ({ org_id: orgId, program_id: i + 1, slug: p.slug, name: p.name, kind: p.kind, description: p.description, active: true })),
    terms: [],
    classes: [],
    class_enrolment: [],
    program_reach: [],
    demographic_counts: [],
    funders: spec.funders.map((f, i) => ({
      org_id: orgId,
      funder_id: i + 1,
      slug: f.slug,
      name: f.name,
      kind: f.kind,
      focus: f.focus,
      guidelines_md: f.guidelines,
      guidelines_updated_on: addDays(today, -between(40, 300)),
    })),
    grants: [],
    grant_deadlines: [],
    grant_payments: [],
    budget_lines: [],
    budget_actuals: [],
    unanswered_questions: [],
  };
  const programId = new Map(spec.programs.map((p, i) => [p.slug, i + 1]));
  const funderId = new Map(spec.funders.map((f, i) => [f.slug, i + 1]));

  // Terms: the previous and current fiscal years, plus next summer if it is
  // already planned (from March on).
  const terms: Term[] = [];
  for (const fy of [...years, currentFy + 1]) {
    for (const t of termsOf(fy)) {
      if (fy === currentFy + 1 && (t.season !== "summer" || today < `${currentFy}-03-01`)) continue;
      terms.push({ ...t, id: terms.length + 1 });
    }
  }
  data.terms = terms.map((t) => ({ org_id: orgId, term_id: t.id, name: t.name, season: t.season, starts_on: t.startsOn, ends_on: t.endsOn }));

  // Classes and their enrolment. Registrations per program and fiscal year feed program_reach.
  const registrations = new Map<string, number>();
  const gradeChildren = new Map<string, number>(); // `${fy}|${programSlug}|${grade}`
  let classId = 0;
  for (const term of terms) {
    for (const [p, program] of spec.programs.entries()) {
      if (!program.seasons.includes(term.season)) continue;
      for (let n = 0; n < program.classesPerTerm; n += 1) {
        classId += 1;
        const grade = program.grades[n % program.grades.length]!;
        const site = spec.sites[(p + n) % spec.sites.length]!;
        const siteId = spec.sites.indexOf(site) + 1;
        const capacity = between(program.capacity[0], program.capacity[1]);
        const sessionsPlanned = term.season === "summer" ? 10 : 12;
        const status =
          term.startsOn > today ? "planned" : term.endsOn < today ? "completed" : "running";
        // One class a year is cancelled (low sign-ups): the last after-school class of each fall.
        const cancelled = term.season === "fall" && n === program.classesPerTerm - 1 && program.classesPerTerm >= 3 && term.fy === currentFy - 1;
        const weekday = (["Mon", "Tue", "Wed", "Thu", "Sat"] as const)[(p + n) % 5]!;
        const sessionsHeld = cancelled
          ? 0
          : status === "completed"
            ? sessionsPlanned - (n === 1 ? 1 : 0)
            : status === "planned"
              ? 0
              : Math.min(sessionsPlanned, Math.max(0, Math.floor(((Date.parse(today) - Date.parse(term.startsOn)) / 86_400_000 / 7) * (sessionsPlanned / 13))));
        data.classes.push({
          org_id: orgId,
          class_id: classId,
          program_id: p + 1,
          term_id: term.id,
          site_id: siteId,
          name: `${program.name}: ${site.name} ${grade} (${term.name})`.slice(0, 120),
          grade_band: grade,
          weekday,
          capacity,
          sessions_planned: sessionsPlanned,
          sessions_held: sessionsHeld,
          status: cancelled ? "cancelled" : status,
        });
        if (cancelled) continue;

        // Enrolment: most classes 70-100% full; the first class of each term is
        // full with a waitlist; the publishing lab's spring class is tiny (shows "<5").
        let enrolled = Math.round(capacity * (0.7 + random() * 0.3));
        let waitlisted = 0;
        if (n === 0 && program.classesPerTerm > 1) {
          enrolled = capacity;
          waitlisted = between(2, 9);
        }
        if (program.classesPerTerm === 1 && term.season === "spring") enrolled = between(3, 4);
        if (status === "planned") enrolled = Math.round(enrolled * 0.6);
        // Most counts are fresh; one running class's count is stale (a brief clean-up item).
        const stale = status === "running" && n === 1 && p === 0;
        const asOf = status === "completed" ? term.endsOn : stale ? addDays(today, -30) : addDays(today, -between(1, 6));
        data.class_enrolment.push({ org_id: orgId, class_id: classId, enrolled, waitlisted, as_of: asOf });

        if (status !== "planned") {
          const key = `${term.fy}|${program.slug}`;
          registrations.set(key, (registrations.get(key) ?? 0) + enrolled);
          const gKey = `${term.fy}|${program.slug}|${grade}`;
          gradeChildren.set(gKey, (gradeChildren.get(gKey) ?? 0) + enrolled);
        }
      }
    }
  }

  // Program reach: participants are registrations; children_served are unique children.
  for (const fy of years) {
    let allChildren = 0;
    const byGrade = new Map<string, number>();
    for (const [p, program] of spec.programs.entries()) {
      const participants = registrations.get(`${fy}|${program.slug}`) ?? 0;
      if (participants === 0) continue;
      const children = Math.max(1, Math.min(participants, Math.round(participants * program.uniqueShare)));
      allChildren += children;
      data.program_reach.push({
        org_id: orgId,
        program_id: p + 1,
        fiscal_year: fy,
        children_served: children,
        participants,
        as_of: fy === currentFy ? addDays(today, -3) : fiscalYearRange(fy).to,
      });
      // Per program: grade band and gender.
      const grades = program.grades.map((g) => gradeChildren.get(`${fy}|${program.slug}|${g}`) ?? 0);
      const gradeCounts = split(children, grades.some((g) => g > 0) ? grades : program.grades.map(() => 1));
      program.grades.forEach((g, i) => {
        byGrade.set(g, (byGrade.get(g) ?? 0) + gradeCounts[i]!);
        data.demographic_counts.push({ org_id: orgId, fiscal_year: fy, program_id: p + 1, dimension: "grade_band", category: g, children: gradeCounts[i]! });
      });
      const genders = DEMOGRAPHICS.gender!;
      split(children, genders.map(([, w]) => w)).forEach((n, i) => {
        if (n > 0) data.demographic_counts.push({ org_id: orgId, fiscal_year: fy, program_id: p + 1, dimension: "gender", category: genders[i]![0], children: n });
      });
    }
    // All programs together: a child in two programs is counted once, so the
    // organisation-wide total is below the sum of the programs.
    const unique = Math.round(allChildren * 0.92);
    const gradeNames = [...byGrade.keys()];
    split(unique, gradeNames.map((g) => byGrade.get(g)!)).forEach((n, i) => {
      data.demographic_counts.push({ org_id: orgId, fiscal_year: fy, program_id: null, dimension: "grade_band", category: gradeNames[i]!, children: n });
    });
    for (const [dimension, categories] of Object.entries(DEMOGRAPHICS)) {
      const weights = categories.map(([name, w]) => (dimension === "borough" && org === "riverside" ? (name === "Bronx" ? 85 : name === "Brooklyn" ? 3 : w) : w));
      split(unique, weights).forEach((n, i) => {
        if (n > 0) data.demographic_counts.push({ org_id: orgId, fiscal_year: fy, program_id: null, dimension, category: categories[i]![0], children: n });
      });
    }
  }
  data.demographic_counts = data.demographic_counts.map((row, i) => ({ ...row, count_id: i + 1 }));

  // Grants, deadlines and payments.
  let grantId = 0;
  let deadlineId = 0;
  let paymentId = 0;
  const deadline = (grant: number, kind: string, dueOn: string, submittedOn: string | null, note = "") => {
    deadlineId += 1;
    data.grant_deadlines.push({ org_id: orgId, deadline_id: deadlineId, grant_id: grant, kind, due_on: dueOn, submitted_on: submittedOn, note });
  };
  const payment = (grant: number, receivedOn: string, amount: number) => {
    // Money arrives in the past only (early in July a payment may not be in yet).
    if (receivedOn > today) return;
    paymentId += 1;
    data.grant_payments.push({ org_id: orgId, payment_id: paymentId, grant_id: grant, received_on: receivedOn, amount });
  };
  const fyStart = fiscalYearRange(currentFy).from;
  const lastFy = fiscalYearRange(currentFy - 1);
  // Upcoming dates spread over the next few months, and one overdue item.
  const soon = [5, 12, 19, 33, 47, 75, 110];
  let soonAt = 0;
  const nextDue = () => addDays(today, soon[soonAt++ % soon.length]!);

  for (const g of spec.grants) {
    const fId = funderId.get(g.funder)!;
    const pId = g.program ? programId.get(g.program)! : null;

    // Last year's grant (complete).
    if (g.previous !== "none") {
      grantId += 1;
      const lastAmount = money(g.amount * 0.9);
      const declined = g.previous === "declined";
      const decided = addDays(lastFy.from, -between(20, 60));
      data.grants.push({
        org_id: orgId, grant_id: grantId, funder_id: fId, program_id: pId, name: g.name, fiscal_year: currentFy - 1,
        status: declined ? "declined" : "closed", amount_requested: lastAmount, amount_awarded: declined ? 0 : lastAmount,
        restricted: g.restricted, decided_on: decided,
      });
      deadline(grantId, "application", addDays(decided, -90), addDays(decided, -93));
      if (!declined) {
        payment(grantId, addDays(decided, 30), money(lastAmount / 2));
        payment(grantId, addDays(lastFy.from, 200), lastAmount - money(lastAmount / 2));
        deadline(grantId, "final_report", addDays(lastFy.to, 45), addDays(lastFy.to, 40));
      }
    }

    // This year's request.
    grantId += 1;
    const id = grantId;
    const base = { org_id: orgId, grant_id: id, funder_id: fId, program_id: pId, name: g.name, fiscal_year: currentFy, amount_requested: g.amount, restricted: g.restricted };
    switch (g.current) {
      case "awarded_paid": {
        const decided = addDays(fyStart, -between(10, 40));
        data.grants.push({ ...base, status: "awarded", amount_awarded: g.amount, decided_on: decided });
        deadline(id, "application", addDays(decided, -80), addDays(decided, -82));
        payment(id, addDays(decided, 25), money(g.amount / 2));
        deadline(id, "interim_report", nextDue(), null, "Use the program-numbers screen for the counts.");
        deadline(id, "final_report", addDays(fiscalYearRange(currentFy).to, 45), null);
        break;
      }
      case "awarded_unpaid": {
        // Awarded more than 60 days ago and no payment yet: a clean-up item.
        const decided = addDays(today, -between(75, 100));
        data.grants.push({ ...base, status: "awarded", amount_awarded: money(g.amount * 0.85), decided_on: decided });
        deadline(id, "application", addDays(decided, -70), addDays(decided, -71));
        // An interim report that is overdue and not sent.
        deadline(id, "interim_report", addDays(today, -4), null, "Waiting on teaching-artist hours from the program team.");
        break;
      }
      case "submitted": {
        const due = addDays(today, -between(20, 50));
        data.grants.push({ ...base, status: "submitted", amount_awarded: null, decided_on: null });
        deadline(id, "application", due, addDays(due, -2));
        deadline(id, "site_visit", nextDue(), null);
        break;
      }
      case "submitted_long": {
        // Submitted more than 120 days ago with no decision: a clean-up item.
        const due = addDays(today, -between(130, 150));
        data.grants.push({ ...base, status: "submitted", amount_awarded: null, decided_on: null });
        deadline(id, "application", due, addDays(due, -1));
        deadline(id, "budget_report", nextDue(), null);
        break;
      }
      case "drafting": {
        data.grants.push({ ...base, status: "drafting", amount_awarded: null, decided_on: null });
        deadline(id, "letter_of_inquiry", addDays(today, -35), addDays(today, -37));
        deadline(id, "application", nextDue(), null, "Draft is with the director for review.");
        break;
      }
      case "prospect": {
        data.grants.push({ ...base, fiscal_year: currentFy + 1, status: "prospect", amount_awarded: null, decided_on: null });
        deadline(id, "letter_of_inquiry", nextDue(), null);
        break;
      }
      case "declined": {
        const decided = addDays(today, -between(30, 60));
        data.grants.push({ ...base, status: "declined", amount_awarded: 0, decided_on: decided });
        deadline(id, "application", addDays(decided, -75), addDays(decided, -76));
        break;
      }
    }
  }

  // Budget lines and monthly actuals. Last year: twelve months. This year:
  // months closed up to the books lag; one new line has no actuals at all
  // (so budget_check says "can't tell yet" for it).
  let lineId = 0;
  const [ty, tm] = today.split("-").map(Number) as [number, number];
  const closed = new Date(Date.UTC(ty, tm - 1 - spec.booksLag, 1));
  const closedThrough = `${closed.getUTCFullYear()}-${pad(closed.getUTCMonth() + 1)}-01`;
  for (const fy of years) {
    const range = fiscalYearRange(fy);
    const lines: Array<[string, string, string | null, number]> = [
      ...spec.expenses.map(([c, p, b]) => ["expense", c, p, b] as [string, string, string | null, number]),
      ...spec.income.map(([c, p, b]) => ["income", c, p, b] as [string, string, string | null, number]),
    ];
    if (fy === currentFy) lines.push(["expense", "Evaluation consultant", null, org === "harbor" ? 12000 : 5000]);
    for (const [kind, category, program, budget] of lines) {
      lineId += 1;
      const budgeted = money(fy === currentFy ? budget : budget * 0.94);
      data.budget_lines.push({ org_id: orgId, line_id: lineId, fiscal_year: fy, kind, category, program_id: program ? programId.get(program)! : null, budgeted });
      if (category === "Evaluation consultant") continue;
      // Each line runs a little over or under plan, decided once per line.
      const pace = 0.85 + random() * 0.3;
      for (let i = 0; i < 12; i += 1) {
        const d = new Date(Date.UTC(Number(range.from.slice(0, 4)), Number(range.from.slice(5, 7)) - 1 + i, 1));
        const month = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-01`;
        if (month > closedThrough) break;
        // Income arrives lumpily (benefit in spring, grants twice a year); expenses are steady.
        const share = kind === "income" ? (category.includes("benefit") ? (i === 9 ? 1 : 0) : i % 6 === 2 ? 0.5 : 0) : 1 / 12;
        const amount = Math.round(budgeted * pace * share * (0.9 + random() * 0.2) * 100) / 100;
        if (amount > 0) data.budget_actuals.push({ org_id: orgId, line_id: lineId, month, amount });
      }
    }
  }

  // Two sample questions the data couldn't answer, for the director's list.
  data.unanswered_questions = [
    { org_id: orgId, asked_by: SAMPLE_ASKER, question: "What was attendance at last month's sessions?", reason: "Attendance is not in the data; only enrolment is.", topic: "classes" },
    { org_id: orgId, asked_by: SAMPLE_ASKER, question: "How many volunteers worked with us this year?", reason: "Volunteer hours are not tracked in Mission Hours.", topic: "other" },
  ];
  return data;
}

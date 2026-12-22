# Mission Hours: client file

**Client:** a small youth creative-writing nonprofit in New York (named here only as "the client"; this fork is public). **Contact:** Kate, executive director. **FDE:** the author of this fork.

> Everything in this repository uses **sample data** for two invented nonprofits, Harbor Writers and Riverside Readers. None of the client's data, and nothing about any child, is in this fork.

## 1. Discovery notes

From a discovery conversation with Kate about how the team answers questions about programs, grants and money today.

**How they work today**

- Five to eight staff: Kate (executive director), a program director, a development (grants) lead, and part-time program staff. Teaching artists are contractors.
- Programs: in-school writing residencies, after-school workshops, a summer camp and a teen publishing program, run in terms (fall, spring, summer) across partner schools, libraries and their own space.
- Student and enrolment records live in a student information system; the team exports its reach and enrolment reports (totals) to answer funders.
- Grants are tracked in a grants dashboard and a spreadsheet: funder, amount requested and awarded, status, deadlines for letters, applications and reports, and payments.
- The budget is approved per fiscal year (**July to June**) in a spreadsheet; the bookkeeper closes each month a few weeks after it ends.
- The team already uses **Claude on a Claude Team plan**.

**What hurts**

- The same numbers are pulled by hand again and again: children served per program for a grant report, upcoming deadlines for the Monday meeting, whether a budget line is on pace before the board meets.
- Numbers drift: "participants" (registrations) and "children served" (unique children) get mixed up in reports.
- Nobody can answer "are we over budget?" until the books close, but people say it anyway.

**Decisions taken in discovery**

1. **Read-only v1.** The assistant reads; staff keep updating the source systems. The only write is logging a question the data couldn't answer, for Kate to review.
2. **Sensitive student data stays out.** No child's name, contact, address, birth date or any per-child record is copied into Mission Hours. Only totals the team already reports to funders: enrolment per class, children served and participants per program and year, and demographic counts. Counts of 1 to 4 show as "<5", and a number that would reveal a suppressed one is "hidden".
3. **Specific tools, plus one guarded explore tool.** Named tools for the questions asked every week (today's brief, program numbers, class status, term numbers, demographics, grant deadlines, grant money, funder history, budget check), and one `explore_data` tool for the rest, limited to allow-listed tables and columns, with no student tables and the budget for directors only.
4. **The client is on Claude Team.** Mission Hours is added as a custom connector in Claude. ChatGPT is supported for staff who use it.
5. **Roles:** director (Kate and the program director: everything, including the budget) and staff (everything except the budget).
6. **Never estimate.** Every number has its source in the same sentence; if no tool has it, the assistant says so and logs the question.

## 2. Proposal (one page)

**Goal.** Give Kate's team answers about programs, grants and budget in seconds, in the Claude they already use, with every number traceable to its source, and no child's information ever leaving the student system.

**In scope (v1)**

- A remote MCP server, "Mission Hours", for the client's organization, with director and staff roles and sign-in through Claude's connector flow.
- Eleven tools: `todays_brief`, `program_numbers`, `class_status`, `term_numbers`, `demographics`, `grant_deadlines`, `grant_money`, `funder_history`, `budget_check`, `explore_data` (guarded), `note_unanswered`.
- Four screens in the chat: today's brief, grant deadlines, program numbers chart, budget panel.
- Board prep and grant report know-how (two skills), funder guidelines as reference documents, and four starter prompts (weekly brief, board prep, grant report numbers, term review).
- Staging and production environments, monitoring, and a release and rollback process.
- Loading the client's data: totals from the student system's reports, the grants tracker and the budget, refreshed monthly under Care.

**Out of scope (v1)**

- Any change to source systems (no writing enrolment, grants or budget from the chat).
- Any per-child data, attendance records or teaching-artist contact details.
- Email or calendar reminders, automatic imports from the student system, and single sign-on.
- A public listing in Claude's or ChatGPT's directories.

**Timeline.** Discovery in week 1, build in weeks 2 and 3, demo and acceptance in week 4, then Care.

## 3. Price

| | Price | |
| --- | --- | --- |
| Discovery | **$600** one-off | Sessions, data map, privacy rules, fixed-scope proposal. |
| Build | **from $1,799** one-off | v1 as above. Extra data sources or tools quoted separately. |
| Care | **$800/month** | Hosting and its costs, monitoring and fixes, monthly data refresh checks, one small change a month, security updates, a monthly review with Kate. |

**Costs behind it:** about $5 to $25 a month of infrastructure (Cloudflare Workers Paid about $5; Neon free or about $20 on a paid plan; Claude is the client's own Team plan). The rest of Care is about four hours a month of FDE time. Prices to be confirmed against the providers' current pricing before signing.

## 4. Demo feedback

**Status: pending.** The live demo with Kate has not happened yet. Record here: the date, who attended, what they tried, what worked, what confused them, and what they asked for.

## 5. Acceptance tests (in the client's words)

Each is run by the client on staging with their own account, then marked **passed** or **failed** with the date. The results below are from my own run on production with the sample nonprofits, before the client demo; the client re-runs them on staging at acceptance.

| # | Acceptance test | Result |
| --- | --- | --- |
| 1 | "When I ask what's on my plate today, I see this fortnight's grant deadlines, anything overdue, and classes that are full or under-enrolled, on one screen." | **passed** 2026-12-22 (run by Saadat on production, as the director of the sample nonprofit Harbor Writers): one screen with 1 overdue deadline, 2 due in 14 days and 6 classes to look at. |
| 2 | "When I ask how many children we served this year, it gives unique children, not registrations, says where the number comes from, and shows small groups as '<5'." | **passed** 2026-12-22: 155 unique children (Harbor) and 75 (Riverside), source named, one small program withheld under the "<5" rule. |
| 3 | "When I ask which grant reports are due in the next 90 days, I get a table I can widen to six months without asking again." | **passed** 2026-12-22: grant-deadlines table with 30/90/180-day buttons and "Show submitted" in the screen. |
| 4 | "When I ask if we're over budget on a line and the books aren't closed, it tells me it can't tell yet instead of guessing." | **passed** 2026-12-22: the evaluation line with no actuals shows "Can't tell yet"; other lines are paced from closed months only. |
| 5 | "When a staff member asks about the budget, they are told it's for directors, and when anyone asks for a child's details, it refuses and offers the class totals." | **partly** 2026-12-22: the child's-details request was refused live with class totals offered; the staff budget refusal is proven by the isolation tests, not yet run live. |
| 6 | "When it doesn't know something, it says so and the question shows up in my brief." | **partly** 2026-12-22: the unanswered question was logged with `note_unanswered` live; its appearance in the brief is covered by the tests, not yet shown live. |

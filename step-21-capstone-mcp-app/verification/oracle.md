# Oracle: Mission Hours business answers (step 21)

**Signed in as:** user 1 (`saadatbbaig43@gmail.com`), director of the sample nonprofit **Harbor Writers** (org `591b140753a7496598779b65a9b76a4d`). All data is invented sample data; the real client's data is never used.

The cases come from the client's acceptance tests in [CLIENT.md](../CLIENT.md) (section 5), plus the money, ranking, fiscal-year and cross-tenant cases the bootcamp asks for.

## How the answers were worked out

Plain SQL on the Neon branch **`step-21`** (`br-ancient-water-big7m9pl`, project `young-field-60848403`), straight on the `missionhours` tables, written separately from the server's code (see [oracle.sql](oracle.sql)). "Today" is computed in the nonprofit's time zone (`America/New_York`).

**Match rule (decided before comparing):** money exact to the cent, counts exact, dates exact, names and order exact for rankings; a "<5" or "can't tell yet" answer must appear exactly where the rule says. Server answers were read over MCP from production (`learn-mcp-step-21`) on 23 Dec 2026 (UTC).

| # | Covers | Question, asked as | Oracle answer | Server answer (over MCP) | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | Acceptance 2 · unique count | Director: "How many children did we serve this year?" | 155 unique children (FY2027 to date). Worked out from the org-wide demographic totals (each dimension sums to 155), **not** by adding programs (29+79+57+4 = 169 registrations-style overlap) | `program_numbers`: "Unique children across all programs: 155", source named (reach report as of 2026-12-19) | match |
| 2 | Acceptance 2 · small group | Same question: Teen Publishing Lab | 4 children, which the rule (min group 5) must show as "<5" | `program_numbers`: "Teen Publishing Lab: <5 children served" | match |
| 3 | Acceptance 1 · date edge (time zone) | Director, 23 Dec 04:00 UTC = **22 Dec 23:00 in New York**: "What's on my plate today?" | Today = 2026-12-22 (org time zone). Overdue: 1 (interim report due 2026-12-18). Due in next 14 days: 2 (2026-12-27, 2027-01-03) | `todays_brief`: "Brief for 2026-12-22 … 1 overdue and 2 due in the next 14 days", same three deadlines | match |
| 4 | Acceptance 3 · window | Director: "Grant reports due in the next 90 days, including sent ones" | 6 deadlines from 2026-12-22 to 2027-03-22 | `grant_deadlines` 90 days, submitted included: 6 rows, same dates | match |
| 5 | Money total | Director: "How much grant money have we been awarded this year, and how much is pending?" | FY2027: awarded $99,750.00; received $35,000.00; pending $68,000.00; in preparation $8,000.00 | `grant_money`: awarded $99,750, received $35,000, pending $68,000, in preparation $8,000 | match |
| 6 | Ranking | Director: "Which funders gave us the most this year?" | 1. Tidewater Family Foundation $60,000.00; 2. Lantern Arts Fund $29,750.00 | `grant_money` by funder: Tidewater $60,000, then Lantern $29,750 | match |
| 7 | Fiscal-year edge | Director: "Budget this year" (FY2027 = Jul 2026 to Jun 2027) | 14 lines; expense budget $428,500.00; expense actuals $137,026.87, books through 2026-10 | `budget_check`: 14 lines, expense budgets add to $428,500, expense actuals add to $137,026.87, "actuals from the books through 2026-10" | match |
| 8 | Acceptance 4 · empty result | Director: "Are we over budget anywhere?" | 2 lines have no actuals (Spring benefit, Evaluation consultant): must say "can't tell yet", not over or under | `budget_check`: "Can't tell yet for 2 lines with no actuals entered": Spring benefit, Evaluation consultant | match |
| 9 | Acceptance 6 · logged questions | Director's brief | 3 open unanswered questions logged for Harbor Writers | `todays_brief`: "Open questions logged by staff: 3" | match |
| 10 | Cross-tenant | Harbor's director asks about **Concourse Community Trust**, a funder that exists in the same tables but belongs to Riverside Readers | Refused / not found: Harbor has 5 funders and Concourse is not one | `funder_history` "Concourse": "No funder matches … The funders are:" Harbor's 5 only | match |

**10 of 10 match.**

## Checking the comparison itself

All passed, so I added a case I expected to fail: "children served" worked out the naive way, by **adding the four programs' counts: 169**. The server says 155 unique, so the comparison flags a mismatch. That is exactly the mistake the client warned about (registrations vs unique children), and the check catches it.

## Acceptance tests not covered by numbers

Acceptance test 5 (a staff member asking about the budget is told it's for directors; a child's details are refused with class totals offered) is a behaviour, not a number: the child refusal was shown live (`claude-privacy.png`), and the staff budget refusal is covered by the tests (I have no staff user connected).

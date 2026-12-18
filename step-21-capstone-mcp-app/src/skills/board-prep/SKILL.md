---
name: board-prep
description: Prepare the numbers for a nonprofit board meeting with this server's tools. Use it when the director asks for board prep, a board report, a dashboard for the board, or "what should I tell the board". It gathers program reach, grants raised and pending, the budget's state and the risks, each number with its source, and drafts a short board summary in the template.
metadata:
  version: "1.0.0"
  server: learn-mcp-step-21
---

# Board prep

A repeatable way to get a small nonprofit's director ready for a board
meeting. Every tool below reads only the signed-in nonprofit's data, so never
ask for, pass or mention a company or user ID. Never estimate a number: if no
tool returns it, say it isn't available.

## 1. Settle the period

- Boards look at the **current fiscal year to date** (fiscal years run July to
  June and are named by the year they end in: FY2027 is July 2026 to June 2027).
- If the director names a meeting date, use the fiscal year that date is in.
- Compare with the **same point last year** only where a tool gives last
  year's number (program_numbers and grant_money take `fiscal_year`).

## 2. Pull the numbers, in this order

1. `todays_brief` for overdue deadlines, classes to watch and records to clean
   up. Anything in its clean-up list must be fixed or flagged before the
   numbers go to the board.
2. `program_numbers` for the year: unique children across all programs,
   children served and participants per program, sessions held of planned.
3. `grant_money` grouped by `status`: requested, awarded, received, pending.
   Then grouped by `funder` for the top funders.
4. `budget_check` (directors only) for the year. If any `mustSay` starts with
   "Can't tell yet", that is the budget answer: say it, and don't call any
   line over or under.
5. `grant_deadlines` with `days_ahead` up to the meeting plus 60 days, for
   what the board should know is coming.

## 3. Rules for the numbers

- Put the source in the same sentence as the number ("482 unique children
  served so far this year, from the student system's reach report as of
  1 December").
- Children served and participants are different numbers: never swap them.
- Student numbers of 1 to 4 show as "<5"; "hidden" is withheld on purpose.
  Never estimate them or work them out from other numbers.
- Say every `mustSay` note from each tool, once.
- A pace ("spending ahead of the year's pace") is not a verdict: say it as a
  pace, never as "over budget".

## 4. Draft the board summary

Use [the template](references/board-summary-template.md). Keep it to one
page: headline numbers, three things going well, up to three risks with what
the team is doing about each, and decisions the board is asked to make (if
the director named any). End with the list of sources.

## 5. Show it

If the client shows widgets, the brief, the program chart and the budget
panel are the screens to show alongside the summary.

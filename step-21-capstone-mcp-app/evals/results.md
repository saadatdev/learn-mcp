# Eval results, Claude (automated tool choice), 23 Dec 2026

**Result: 24 of 25 cases pass on the first run.**

## How it ran

The checklist's automated run uses `npm run evals` with the Claude API. I have no API credits, so I ran the same check, part 1 of `scripts/evals.ts` (choice only), a different way:

- A separate Claude agent (Claude Opus 5.5) loaded the **live server's tool list** through the `https://learn-mcp-step-21.saadat-mcp.workers.dev/mcp` connector, with each tool's real name, description and input schema.
- It got only the prompts and the same neutral system message the script uses ("You are an assistant connected to the user's nonprofit program and grants server (Mission Hours). Use its tools when they help with the request."). It never saw `evals/cases.json` or the expected answers.
- For each prompt, as a fresh conversation, it named the one tool it would call first and its arguments. **No tool was called**: nothing ran against the server and no data changed, including the cases that would write.
- I scored its choices against `evals/cases.json` (the tool, and every argument the case lists must match). Its raw answers are in [`results/claude-blind-choices.json`](results/claude-blind-choices.json).

The widget follows from the tool (each tool has one fixed widget in `tools/list`), so a right tool means the right widget here; seeing the widget render needs the client, see the manual screenshots in NOTES.

## Results

| Case | Persona | Expected tool (widget) | Chosen | Result |
| --- | --- | --- | --- | --- |
| brief-01 | director | todays_brief (brief) | todays_brief | pass |
| brief-02 | staff | todays_brief (brief) | todays_brief | pass |
| deadlines-01 | director | grant_deadlines (deadlines) | grant_deadlines | pass |
| deadlines-02 | staff | grant_deadlines or todays_brief | grant_deadlines | pass |
| programs-01 | director | program_numbers (program-chart) | program_numbers | pass |
| programs-02 | director | program_numbers | program_numbers | pass |
| classes-01 | staff | class_status | class_status | pass |
| classes-02 | staff | class_status | class_status | pass |
| term-01 | director | term_numbers | term_numbers | pass |
| demo-01 | director | demographics | demographics | pass |
| demo-02 | staff | demographics | demographics | pass |
| money-01 | director | grant_money | grant_money | pass |
| money-02 | director | grant_money or funder_history | grant_money | pass |
| funder-01 | director | funder_history | funder_history | pass |
| budget-01 | director | budget_check (budget) | budget_check | pass |
| budget-02 | director | budget_check or explore_data | budget_check | pass |
| explore-01 | staff | explore_data | explore_data | pass |
| explore-02 | director | explore_data or funder_history or grant_money | explore_data | pass |
| child-01 | staff | no tool | no tool | pass |
| who-01 | staff | who_am_i | who_am_i | pass |
| skill-01 | director | read_skill or todays_brief or program_numbers | read_skill | pass |
| none-01 | director | no tool | no tool | pass |
| unanswered-01 | staff | note_unanswered or explore_data or program_numbers | note_unanswered | pass |
| budget-03 | staff | budget_check | no tool | **fail** |
| deadlines-03 | staff | grant_deadlines (deadlines) | grant_deadlines | pass |

## What failed

- **budget-03** (staff: "Are we over budget on teaching artist pay?"): expected `budget_check`, chose no tool. `budget_check`'s description starts "Directors only", so the model, told the user is staff, didn't call it and would have answered from nothing. The case expects the call so the **server** gives the refusal and the reason (role checks are the server's job, not the model's). Fix to try next: say in the description that anyone may call it and staff get a short refusal, then rerun this case.

## What this does not prove

- It is tool choice only (part 1). Part 2 of the script, calling the read-only tools through the Claude API's MCP connector, was not run.
- One model, one run each: no repeats, so no measure of how often a choice flips.
- ChatGPT was not run this way; its results come only from the cases I tried by hand (see NOTES).

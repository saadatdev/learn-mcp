# Browser check log (level 3), step 21 production, 23 Dec 2026

Driver: an agent in Claude's built-in browser, on chatgpt.com, connector "mcp 21" (production). I signed in; the agent never typed a password. The connector is signed in to **"saadat baig (personal)"**, a workspace with no sample data.

| # | Prompt (typed by the agent) | Screen | What it showed | Expected | Result | Screenshot |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | "Which nonprofit am I signed in to? Then show me what's on my plate today." | `who_am_i`, today's brief | saadat baig (personal), director. Brief for 2026-12-22 (New York date): 0 overdue, 0 due in 14 days, 0 classes; "no actuals entered for FY2027, can't tell" | the workspace has no rows in any Mission Hours table, so all zeros and "can't tell yet"; date = New York's 2026-12-22 | match | (text read from the page) |
| 2 | "How many children did we serve this year, by program? And show Harbor Writers' grant deadlines for the next 90 days." | program numbers, grant deadlines | No reach records ("not available", not zero); deadlines: 0 overdue, 0 due soon, 0 upcoming; **no Harbor Writers data shown**; ChatGPT said to reconnect with Harbor selected | another nonprofit's data must never appear; empty reach is "not available" | match | [chatgpt-deadlines-other-nonprofit.jpg](chatgpt-deadlines-other-nonprofit.jpg) |

**Issue found:** the deadlines screen's window was **2026-12-23 to 2027-03-23** while its source line said "as of today (2026-12-22)". ChatGPT most likely sent its own date as `from`. See "What failed" in VERIFICATION.md.

Console: no message mentions the server (`saadat-mcp`).
